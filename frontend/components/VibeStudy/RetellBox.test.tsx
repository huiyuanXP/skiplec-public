import { testChineseErrors, testLocale } from '@/test/localeI18n'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VibeRetellComparison, VibeRetellEntry, VibeRetellTarget } from '../../services/api/vibeStudyApi'
import { RetellBox } from './RetellBox'
import { createVibeRuntime, VibeRuntimeContext, type VibeRuntime } from './vibeRuntime'
import { createVibeTestServer, type SettleOptions, type StartTurnBody, type VibeTestServer } from './vibeTestServer'

vi.mock('@panzoom/panzoom', () => vi.importActual('@panzoom/panzoom/dist/panzoom.es.js'))
const language = vi.hoisted(() => ({ current: 'en' }))
vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? ({
    i18n: { language: language.current, resolvedLanguage: language.current },
    t: (key: string, options?: Record<string, unknown>) =>
      Object.entries(options ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))
vi.mock('../MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p> }))

const corrected: VibeRetellComparison = {
  title: 'Memory',
  items: [
    { status: 'correct', said: 'An address', expected: 'An address' },
    { status: 'wrong', said: 'Cache miss', expected: 'TLB miss', why: 'Page mappings are separate.' },
    { status: 'missing', said: null, expected: 'Walk the table', link: 'On a miss' },
  ],
}
const entry = (
  overrides: Partial<VibeRetellEntry['verdict']> = {},
  retelling = 'Cache miss',
  created_at = '2026-12-15T10:00:00Z',
): VibeRetellEntry => ({
  id: 'entry-1',
  created_at,
  mode: 'retell',
  retelling,
  stem: 'How does it work?',
  reference: 'Translation table',
  verdict: { correct: false, error_cause: null, feedback: 'Check this model.', comparison: corrected, ...overrides },
})
const judged = (overrides: Partial<VibeRetellEntry['verdict']> = {}, retelling = 'Cache miss') => ({
  entry: entry(overrides, retelling),
  recording: { kind: 'recorded' as const, count: 1 },
})

const button = (name: string) => screen.getByRole('button', { name })
const NOTE_REPLY: VibeRetellTarget = { kind: 'note_branch', reply_id: 'reply-1' }
let server: VibeTestServer
let runtime: VibeRuntime

const renderBox = (box: JSX.Element) =>
  render(box, {
    wrapper: ({ children }) => <VibeRuntimeContext.Provider value={runtime}>{children}</VibeRuntimeContext.Provider>,
  })

function box(props: Partial<Parameters<typeof RetellBox>[0]> = {}) {
  return (
    <RetellBox
      retellId="task/reply-1"
      taskId="task"
      target={{ ...NOTE_REPLY }}
      original={<p>Reference</p>}
      stem="How does it work?"
      context={{ scope: { kind: 'html_note', task_id: 'task', file_name: 'note.md' } as never, model: 'test-model', provider: 'test-provider' }}
      {...props}
    />
  )
}

function start(options: { submit?: boolean; mode?: 'retell' | 'self-test'; text?: string; target?: VibeRetellTarget } = {}) {
  const { submit = true, mode = 'retell', text = 'Cache miss', target } = options
  const onExplore = vi.fn()
  const view = renderBox(box({ mode, onExplore, ...(target ? { target } : {}) }))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } })
  if (submit) fireEvent.click(button(mode === 'retell' ? 'Check my retelling' : 'Check my answer'))
  return { onExplore, view }
}

const runningTurn = () =>
  [...server.turns.values()].find((turn) => turn.input.kind === 'retell' && turn.status === 'running')

async function settleLatest(options: SettleOptions, output = judged()) {
  const turn = await waitFor(() => {
    const found = runningTurn()
    expect(found).toBeDefined()
    return found
  })
  if (!turn) throw new Error('The server has no running retell turn.')
  server.settle(turn.id, { output: output as never, ...options })
  return turn
}

const postCount = () => server.calls('POST', /\/notes\/task\/turns$/).length

beforeEach(() => {
  language.current = 'en'
  server = createVibeTestServer()
  vi.stubGlobal('fetch', server.fetch)
  runtime = createVibeRuntime()
})

afterEach(() => {
  server.reset()
  vi.unstubAllGlobals()
})

describe('Retell comparison', () => {
  it('uses each paragraph’s language when showing a judged retelling', async () => {
    const text = '请解释骨字。\n人体の骨格構造と関節運動'
    start()
    await settleLatest({}, judged({ comparison: null }, text))
    expect(await screen.findByText('请解释骨字。')).toHaveAttribute('lang', 'zh-CN')
    expect(screen.getByText('人体の骨格構造と関節運動')).toHaveAttribute('lang', 'ja')
  })

  it('contrasts a mistaken statement and an omission with the corrected model and can branch from the correction', async () => {
    const { onExplore } = start()
    await settleLatest({})
    const actual = await screen.findByRole('img')
    expect(actual).toHaveTextContent('Cache miss')
    expect(actual).toHaveTextContent('TLB miss')
    expect(actual).toHaveTextContent('Walk the table')
    expect(actual.querySelector('[stroke-dasharray]')).toBeTruthy()
    expect(actual.innerHTML).toContain('--vs-bad')
    fireEvent.click(button('Corrected model'))
    expect(screen.getByRole('img')).not.toHaveTextContent('Cache miss')
    expect(screen.getByRole('img')).toHaveTextContent('TLB miss')
    expect(screen.getByRole('img').innerHTML).toContain('--vs-marker')
    expect(screen.getByRole('img').querySelector('[stroke-dasharray]')).toBeNull()
    fireEvent.click(screen.getByText('Why these changes?'))
    expect(screen.getByText('Page mappings are separate.')).toBeVisible()
    fireEvent.click(button('Explore TLB miss'))
    expect(onExplore).toHaveBeenCalledWith('TLB miss')
    fireEvent.click(button('Your model'))
    fireEvent.click(button('Retell again'))
    expect(screen.getByRole('textbox')).toHaveValue('Cache miss')
    expect(postCount()).toBe(1)
  })

  it('shows one model for a correct retelling and handles untrusted words as text', async () => {
    const label = '<script>boom</script>'
    start()
    await settleLatest(
      {},
      judged({
        correct: true,
        comparison: { title: 'Safe', items: [{ status: 'correct', said: label, expected: label }] },
      }),
    )
    const diagram = await screen.findByRole('img')
    expect(diagram.querySelector('script')).toBeNull()
    expect(diagram).toHaveTextContent(label)
    expect(screen.queryByRole('button', { name: 'Corrected model' })).toBeNull()
  })

  it('sends the target and the learner’s words in the interface language', async () => {
    language.current = 'zh-CN'
    start()
    await settleLatest({})
    await screen.findByText('Check this model.')

    const body = server.calls('POST', /\/notes\/task\/turns$/)[0].body as StartTurnBody
    expect(body).toMatchObject({ provider: 'test-provider', model: 'test-model' })
    expect(body.input).toEqual({
      kind: 'retell',
      mode: 'retell',
      target: NOTE_REPLY,
      retelling: 'Cache miss',
      language: 'zh',
    })
  })

  it('hides the reference until a self-test is graded, then reveals it without grading again', async () => {
    start({ submit: false, mode: 'self-test' })
    expect(screen.getByRole('region', { name: 'Self-test' })).toBeVisible()
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('Cache miss')
    expect(screen.queryByText('Reference')).toBeNull()
    expect(screen.queryByRole('button', { name: 'View original' })).toBeNull()
    fireEvent.click(button('Check my answer'))
    await settleLatest({})
    await screen.findByText('Check this model.')
    expect((server.calls('POST', /\/notes\/task\/turns$/)[0].body as StartTurnBody).input).toMatchObject({
      mode: 'self-test',
    })
    fireEvent.click(button('View reference answer'))
    expect(screen.getByText('Reference')).toBeVisible()
    fireEvent.click(button('Try again'))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.queryByText('Reference')).toBeNull()
  })

  it('keeps judging when the panel leaves and shows the result on return', async () => {
    const { view } = start()
    await screen.findByText('Checking...')
    view.unmount()
    expect(server.calls('DELETE', /\/vibe-study\/turns\//)).toHaveLength(0)

    await settleLatest({})
    const back = renderBox(box())
    expect(await screen.findByText('Check this model.')).toBeVisible()
    expect(screen.getByRole('img')).toHaveTextContent('TLB miss')
    expect(back.container.querySelector('blockquote')).toHaveTextContent('Cache miss')
    expect(screen.getByText('Recorded as an answer on 1 knowledge points.')).toBeInTheDocument()
    expect(screen.queryByText('Checking...')).toBeNull()
  })

  it('shows the verdict when resubmitting words whose judged answer is already stored', async () => {
    start()
    await settleLatest({ save_error: 'disk full' })
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full')
    expect(screen.getByRole('textbox')).toHaveValue('Cache miss')
    expect(screen.queryByText('Check this model.')).toBeNull()

    fireEvent.click(button('Check my retelling'))

    expect(await screen.findByText('Check this model.')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('img')).toHaveTextContent('TLB miss')
    expect(server.turns.size).toBe(1)
    expect(server.retells).toHaveLength(1)
    expect(postCount()).toBe(2)
  })

  it('stops judging on the server when the learner closes the box', async () => {
    start()
    await screen.findByText('Checking...')
    const turn = await waitFor(() => {
      const found = runningTurn()
      expect(found).toBeDefined()
      return found
    })
    if (!turn) throw new Error('The server has no running retell turn.')
    fireEvent.click(button('Cancel'))
    await waitFor(() =>
      expect(server.calls('DELETE', new RegExp(`/vibe-study/turns/${turn.id}$`))).toHaveLength(1),
    )
    expect(server.turns.get(turn.id)?.status).toBe('stopped')
    expect(screen.queryByText('Check this model.')).toBeNull()
    expect(screen.queryByText('Checking...')).toBeNull()
  })

  testChineseErrors('explains an unclassified retell failure', async (message, expected) => {
    server.failNext('POST', /\/notes\/task\/turns$/, { status: 503, detail: message })
    start({ submit: false })
    fireEvent.click(button('检查我的复述'))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('keeps the words and the reason when judging fails while away', async () => {
    let release!: (response: Response) => void
    server.override(
      'POST',
      /\/notes\/task\/turns$/,
      () => new Promise<Response>((resolve) => (release = resolve)),
    )
    const { view } = start()
    await waitFor(() => expect(postCount()).toBe(1))
    view.unmount()
    await act(async () => release(Response.json({ detail: 'upstream failed' }, { status: 502 })))

    renderBox(box())
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The model could not judge this. Try again or pick another model.',
    )
    expect(screen.getByRole('textbox')).toHaveValue('Cache miss')
  })

  it('explains a low balance, a changed target and a timeout with retryable wording', async () => {
    for (const [status, message] of [
      [402, 'Your balance is too low to check this. Top up and try again.'],
      [409, 'This content changed or was removed. Reopen it and try again.'],
      [504, 'The model took too long to answer. Try again.'],
    ] as const) {
      runtime = createVibeRuntime()
      server = createVibeTestServer()
      vi.stubGlobal('fetch', server.fetch)
      server.failNext('POST', /\/notes\/task\/turns$/, { status, detail: 'failed' })
      const { view } = start()
      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      expect(screen.getByRole('textbox')).toHaveValue('Cache miss')
      view.unmount()
    }
  })

  it('accepts an Enter submission once, leaving Shift+Enter and IME composition for the editor', async () => {
    start({ submit: false })
    const text = screen.getByRole('textbox')
    fireEvent.keyDown(text, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(text, { key: 'Enter', isComposing: true })
    expect(postCount()).toBe(0)
    fireEvent.keyDown(text, { key: 'Enter' })
    fireEvent.keyDown(text, { key: 'Enter' })
    await settleLatest({})
    expect(await screen.findByText('Check this model.')).toBeVisible()
    expect(postCount()).toBe(1)
  })

  it('shows the newest saved result for this content again', async () => {
    server.addRetell('task', 'retell', NOTE_REPLY, entry({ feedback: 'Newest feedback' }, 'Newest retelling', '2026-12-16T10:00:00Z'))
    server.addRetell('task', 'retell', NOTE_REPLY, entry({}, 'Older retelling', '2026-12-15T10:00:00Z'))
    const view = renderBox(box())

    expect(await screen.findByText('Newest feedback')).toBeVisible()
    expect(view.container.querySelector('blockquote')).toHaveTextContent('Newest retelling')
    expect(screen.getByText(/^Saved on /)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    const reads = server.calls('GET', /\/notes\/task\/retell$/).length
    expect(reads).toBe(1)
    expect(server.calls('GET', /\/notes\/task\/retell$/)[0].search.get('reply_id')).toBe('reply-1')
    view.rerender(box())
    expect(server.calls('GET', /\/notes\/task\/retell$/)).toHaveLength(reads)
  })

  it('reads the other version’s result on a switch, and keeps words already started', async () => {
    const version = (created_at: string): VibeRetellTarget => ({ kind: 'explanation', created_at })
    server.addRetell('task', 'retell', version('old'), entry({ feedback: 'About the old version' }, 'Old words', '2026-12-16T10:00:00Z'))
    const view = renderBox(box({ target: version('new') }))
    await waitFor(() => expect(server.calls('GET', /\/notes\/task\/retell$/)).toHaveLength(1))
    await act(async () => view.rerender(box({ target: version('old') })))
    expect(await screen.findByText('About the old version')).toBeVisible()
    await act(async () => view.rerender(box({ target: version('new') })))
    expect(screen.queryByText('About the old version')).toBeNull()

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My draft' } })
    await act(async () => view.rerender(box({ target: version('old') })))
    expect(screen.getByRole('textbox')).toHaveValue('My draft')
  })

  it('offers Retry when the last attempt could not be read and shows it after the retry', async () => {
    server.failNext('GET', /\/notes\/task\/retell$/, 'offline')
    server.addRetell('task', 'retell', NOTE_REPLY, entry({ feedback: 'Earlier feedback' }, 'Earlier retelling'))
    const view = renderBox(box())
    expect(await screen.findByRole('alert')).toHaveTextContent('Your last attempt could not be loaded. offline')
    expect(screen.getByRole('textbox')).toBeEnabled()

    fireEvent.click(button('Retry'))
    expect(await screen.findByText('Earlier feedback')).toBeVisible()
    expect(view.container.querySelector('blockquote')).toHaveTextContent('Earlier retelling')
    expect(server.calls('GET', /\/notes\/task\/retell$/)).toHaveLength(2)
  })

  it('keeps the learner’s words when they type while the history is being read', async () => {
    let fail!: (error: unknown) => void
    server.override(
      'GET',
      /\/notes\/task\/retell$/,
      () => new Promise<Response>((_resolve, reject) => (fail = reject)),
    )
    renderBox(box())
    await waitFor(() => expect(server.calls('GET', /\/notes\/task\/retell$/)).toHaveLength(1))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My own words' } })
    await act(async () => fail(new Error('offline')))
    expect(screen.getByRole('textbox')).toHaveValue('My own words')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('hides the read failure once the learner starts typing and keeps their words', async () => {
    server.failNext('GET', /\/notes\/task\/retell$/, 'offline')
    renderBox(box())
    expect(await screen.findByRole('alert')).toHaveTextContent('Your last attempt could not be loaded. offline')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Draft words' } })
    expect(screen.getByRole('textbox')).toHaveValue('Draft words')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  testChineseErrors('explains a retell history read failure in Chinese', async (message, expected) => {
    server.override('GET', /\/notes\/task\/retell$/, () => {
      throw new Error(message)
    })
    renderBox(box())
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(`上一次的作答没有加载成功。${expected}`)
    expect(within(alert).getByRole('button', { name: '重试' })).toBeEnabled()
  })
})
