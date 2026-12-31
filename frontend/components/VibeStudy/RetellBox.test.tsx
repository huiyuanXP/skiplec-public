import { testChineseErrors, testLocale } from '@/test/localeI18n'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VibeRetellComparison, VibeRetellEntry, VibeRetellTarget } from '../../services/api/vibeStudyApi'
import { RetellBox } from './RetellBox'
import { createVibeRuntime, VibeRuntimeContext, type VibeRuntime } from './vibeRuntime'

vi.mock('@panzoom/panzoom', () => vi.importActual('@panzoom/panzoom/dist/panzoom.es.js'))
const language = vi.hoisted(() => ({ current: 'en' }))
vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? ({
    i18n: { language: language.current, resolvedLanguage: language.current },
    t: (key: string, options?: Record<string, unknown>) =>
      Object.entries(options ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))
const { judge, listRetells } = vi.hoisted(() => ({ judge: vi.fn(), listRetells: vi.fn() }))
const ApiError = vi.hoisted(
  () =>
    class extends Error {
      constructor(
        message: string,
        readonly statusCode: number,
      ) {
        super(message)
      }
    },
)
vi.mock('../../services/api', () => ({
  apiService: { judgeVibeRetell: judge, listVibeRetells: listRetells },
  ApiError,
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
const entry = (overrides: Partial<VibeRetellEntry['verdict']> = {}, retelling = 'Cache miss'): VibeRetellEntry => ({
  id: 'entry-1',
  created_at: '2026-12-15T10:00:00Z',
  mode: 'retell',
  retelling,
  stem: 'How does it work?',
  reference: 'Translation table',
  verdict: { correct: false, error_cause: null, feedback: 'Check this model.', comparison: corrected, ...overrides },
})
const judged = (overrides: Partial<VibeRetellEntry['verdict']> = {}) => ({
  entry: entry(overrides),
  recording: { kind: 'recorded' as const, count: 1 },
})

const button = (name: string) => screen.getByRole('button', { name })
const NOTE_REPLY: VibeRetellTarget = { kind: 'note_branch', reply_id: 'reply-1' }
let runtime: VibeRuntime

const renderBox = (box: JSX.Element) =>
  render(box, {
    wrapper: ({ children }) => <VibeRuntimeContext.Provider value={runtime}>{children}</VibeRuntimeContext.Provider>,
  })

function box(props: Partial<Parameters<typeof RetellBox>[0]> = {}) {
  return (
    <RetellBox
      retellId="reply"
      taskId="task"
      target={{ ...NOTE_REPLY }}
      original={<p>Reference</p>}
      stem="How does it work?"
      selection={{ model: 'test-model', provider: 'test-provider' }}
      {...props}
    />
  )
}

const start = (submit = true, mode: 'retell' | 'self-test' = 'retell') => {
  const onExplore = vi.fn()
  const view = renderBox(box({ mode, onExplore }))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Cache miss' } })
  if (submit) fireEvent.click(button(mode === 'retell' ? 'Check my retelling' : 'Check my answer'))
  return { onExplore, view }
}

describe('Retell comparison', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    runtime = createVibeRuntime()
    language.current = 'en'
    listRetells.mockResolvedValue({ task_id: 'task', entries: [] })
  })

  it('uses each paragraph’s language when showing a judged retelling', async () => {
    const text = '请解释骨字。\n人体の骨格構造と関節運動'
    judge.mockResolvedValue({ ...judged(), entry: entry({ comparison: null }, text) })
    start()
    expect(await screen.findByText('请解释骨字。')).toHaveAttribute('lang', 'zh-CN')
    expect(screen.getByText('人体の骨格構造と関節運動')).toHaveAttribute('lang', 'ja')
  })

  it('contrasts a mistaken statement and an omission with the corrected model and can branch from the correction', async () => {
    judge.mockResolvedValue(judged())
    const { onExplore } = start()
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
    expect(judge).toHaveBeenCalledTimes(1)
  })

  it('shows one model for a correct retelling and handles untrusted words as text', async () => {
    const label = '<script>boom</script>'
    judge.mockResolvedValue(
      judged({
        correct: true,
        comparison: { title: 'Safe', items: [{ status: 'correct', said: label, expected: label }] },
      }),
    )
    start()
    const diagram = await screen.findByRole('img')
    expect(diagram.querySelector('script')).toBeNull()
    expect(diagram).toHaveTextContent(label)
    expect(screen.queryByRole('button', { name: 'Corrected model' })).toBeNull()
  })

  it('sends the target and the learner’s words in the interface language, and nothing to judge against', async () => {
    language.current = 'zh-CN'
    judge.mockResolvedValue(judged())
    start()
    await screen.findByText('Check this model.')

    expect(judge).toHaveBeenCalledWith(
      'task',
      {
        mode: 'retell',
        target: NOTE_REPLY,
        retelling: 'Cache miss',
        language: 'zh',
        provider: 'test-provider',
        model: 'test-model',
      },
      { signal: expect.any(AbortSignal) },
    )
  })

  it('hides the reference until a self-test is graded, then reveals it without grading again', async () => {
    judge.mockResolvedValue(judged())
    start(false, 'self-test')
    expect(screen.getByRole('region', { name: 'Self-test' })).toBeVisible()
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('Cache miss')
    expect(screen.queryByText('Reference')).toBeNull()
    expect(screen.queryByRole('button', { name: 'View original' })).toBeNull()
    fireEvent.click(button('Check my answer'))
    await screen.findByText('Check this model.')
    expect(judge.mock.calls[0][1].mode).toBe('self-test')
    fireEvent.click(button('View reference answer'))
    expect(screen.getByText('Reference')).toBeVisible()
    fireEvent.click(button('Try again'))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.queryByText('Reference')).toBeNull()
  })

  it('keeps judging when the panel leaves and shows the result on return', async () => {
    let finish: () => void = () => undefined
    judge.mockImplementation(() => new Promise((resolve) => (finish = () => resolve(judged()))))
    const { view } = start()
    view.unmount()
    expect(judge.mock.calls[0][2].signal.aborted).toBe(false)

    const back = renderBox(box())
    await act(async () => finish())
    expect(await screen.findByText('Check this model.')).toBeVisible()
    expect(screen.getByRole('img')).toHaveTextContent('TLB miss')
    expect(back.container.querySelector('blockquote')).toHaveTextContent('Cache miss')
    expect(screen.getByText('Recorded as an answer on 1 knowledge points.')).toBeInTheDocument()
    expect(screen.queryByText('Checking...')).toBeNull()
  })

  it('stops judging when the learner closes the box', async () => {
    let finish: () => void = () => undefined
    judge.mockImplementation(() => new Promise((resolve) => (finish = () => resolve(judged()))))
    start()
    await screen.findByText('Checking...')
    fireEvent.click(button('Cancel'))
    expect(judge.mock.calls[0][2].signal.aborted).toBe(true)
    await act(async () => finish())
    expect(screen.queryByText('Check this model.')).toBeNull()
  })

  testChineseErrors('explains an unclassified retell failure', async (message, expected) => {
    judge.mockRejectedValueOnce(new ApiError(message, 503))
    start(false)
    fireEvent.click(button('检查我的复述'))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('keeps the words and the reason when judging fails while away', async () => {
    let reject: (failure: unknown) => void = () => undefined
    judge.mockImplementation(() => new Promise((_resolve, fail) => (reject = fail)))
    const { view } = start()
    view.unmount()
    await act(async () => reject(new ApiError('upstream failed', 502)))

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
      runtime.reset()
      runtime = createVibeRuntime()
      vi.clearAllMocks()
      listRetells.mockResolvedValue({ task_id: 'task', entries: [] })
      judge.mockRejectedValueOnce(new ApiError('failed', status))
      const { view } = start()
      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      expect(screen.getByRole('textbox')).toHaveValue('Cache miss')
      view.unmount()
    }
  })

  it('accepts an Enter submission once, leaving Shift+Enter and IME composition for the editor', async () => {
    judge.mockResolvedValue(judged())
    start(false)
    const text = screen.getByRole('textbox')
    fireEvent.keyDown(text, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(text, { key: 'Enter', isComposing: true })
    expect(judge).not.toHaveBeenCalled()
    fireEvent.keyDown(text, { key: 'Enter' })
    fireEvent.keyDown(text, { key: 'Enter' })
    expect(await screen.findByText('Check this model.')).toBeVisible()
    expect(judge).toHaveBeenCalledTimes(1)
  })

  it('shows the newest saved result for this content again', async () => {
    listRetells.mockResolvedValue({
      task_id: 'task',
      entries: [entry({ feedback: 'Newest feedback' }, 'Newest retelling'), entry({}, 'Older retelling')],
    })
    const view = renderBox(box())

    expect(await screen.findByText('Newest feedback')).toBeVisible()
    expect(view.container.querySelector('blockquote')).toHaveTextContent('Newest retelling')
    expect(screen.getByText(/^Saved on /)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(listRetells).toHaveBeenCalledWith('task', 'retell', NOTE_REPLY)
    view.rerender(box())
    expect(listRetells).toHaveBeenCalledTimes(1)
  })

  it('reads the other version’s result on a switch, and keeps words already started', async () => {
    const version = (created_at: string): VibeRetellTarget => ({ kind: 'explanation', created_at })
    listRetells.mockImplementation(async (_task, _mode, target: { created_at: string }) => ({
      task_id: 'task',
      entries: target.created_at === 'old' ? [entry({ feedback: 'About the old version' })] : [],
    }))
    const view = renderBox(box({ target: version('new') }))
    await act(async () => view.rerender(box({ target: version('old') })))
    expect(screen.getByText('About the old version')).toBeVisible()
    await act(async () => view.rerender(box({ target: version('new') })))
    expect(screen.queryByText('About the old version')).toBeNull()

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My draft' } })
    await act(async () => view.rerender(box({ target: version('old') })))
    expect(screen.getByRole('textbox')).toHaveValue('My draft')
  })

  it('offers Retry when the last attempt could not be read and shows it after the retry', async () => {
    listRetells
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ task_id: 'task', entries: [entry({ feedback: 'Earlier feedback' }, 'Earlier retelling')] })
    const view = renderBox(box())
    expect(await screen.findByRole('alert')).toHaveTextContent('Your last attempt could not be loaded. offline')
    expect(screen.getByRole('textbox')).toBeEnabled()

    fireEvent.click(button('Retry'))
    expect(await screen.findByText('Earlier feedback')).toBeVisible()
    expect(view.container.querySelector('blockquote')).toHaveTextContent('Earlier retelling')
    expect(listRetells).toHaveBeenCalledTimes(2)
  })

  it('keeps the learner’s words when they type while the history is being read', async () => {
    let fail: (error: unknown) => void = () => undefined
    listRetells.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
    renderBox(box())
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My own words' } })
    await act(async () => fail(new Error('offline')))
    expect(screen.getByRole('textbox')).toHaveValue('My own words')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('hides the read failure once the learner starts typing and keeps their words', async () => {
    listRetells.mockRejectedValueOnce(new Error('offline'))
    renderBox(box())
    expect(await screen.findByRole('alert')).toHaveTextContent('Your last attempt could not be loaded. offline')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Draft words' } })
    expect(screen.getByRole('textbox')).toHaveValue('Draft words')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  testChineseErrors('explains a retell history read failure in Chinese', async (message, expected) => {
    listRetells.mockRejectedValueOnce(new Error(message))
    renderBox(box())
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(`上一次的作答没有加载成功。${expected}`)
    expect(within(alert).getByRole('button', { name: '重试' })).toBeEnabled()
  })
})
