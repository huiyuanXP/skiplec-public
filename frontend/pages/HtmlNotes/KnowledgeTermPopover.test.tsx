import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAccountSession } from '@/lib/accountSession'
import { setTestLanguage, testChineseErrors } from '@/test/localeI18n'
import { renderSlotTree, settleLazyContent } from '@/test/slotHarness'
import type { KnowledgePointDetail } from '../../services/api/knowledgeApi'
import { KnowledgeTermPopover } from './KnowledgeTermPopover'

vi.mock('react-i18next', () => import('@/test/localeI18n'))

const navigate = vi.fn()
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}))
vi.mock('@/components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }),
}))

const { api } = vi.hoisted(() => ({
  api: { getKnowledgePoint: vi.fn(), deleteKnowledgePoint: vi.fn(), explainKnowledgePoint: vi.fn(), listCourses: vi.fn() },
}))
vi.mock('../../services/api', () => ({ apiService: api, API_BASE_URL: '/api' }))

const CARD_HEIGHT = 320
const detail: KnowledgePointDetail = {
  id: 'p1',
  term: 'Gradient descent',
  kind: 'concept',
  definition: 'A first-order optimizer.',
  version: 'v1',
  source_task_id: null,
  mastery: 100,
  mastery_source: 'manual',
  needs_attention: false,
  review_step: 0,
  next_review_at: null,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  answers: [],
  answers_truncated: false,
  explanation: null,
  explanation_unavailable: false,
  changes: [],
}

function propsAt(top = 100) {
  const { getByText } = render(<p>gradient descent</p>)
  const range = document.createRange()
  range.selectNodeContents(getByText('gradient descent').childNodes[0])
  range.getBoundingClientRect = () => new DOMRect(100, top, 80, 20)
  return {
    active: { pointId: 'p1', term: 'Matched term', range, via: 'keyboard' as const },
    pin: vi.fn(),
    cardHover: { onPointerOver: vi.fn(), onPointerLeave: vi.fn() },
    saveNote: vi.fn().mockResolvedValue(true),
    taskId: 'task-1',
    onClose: vi.fn(),
    onChanged: vi.fn(),
  }
}

async function openAt(top: number) {
  render(<KnowledgeTermPopover {...propsAt(top)} />)
  const card = await screen.findByRole('dialog', { name: detail.term })
  await waitFor(() => expect(card.style.top).not.toBe(''))
  return card
}

function menuItem(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
  return screen.getByRole('menuitem', { name })
}

beforeEach(() => {
  setAccountSession('reader')
  api.getKnowledgePoint.mockResolvedValue(detail)
  api.listCourses.mockResolvedValue([])
  vi.stubGlobal('innerHeight', 800)
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockImplementation(() => window.innerHeight)
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1024)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    const height = this.textContent?.includes('Long explanation') ? 781 : CARD_HEIGHT
    return Math.min(height, parseFloat(this.style.maxHeight) || Infinity)
  })
})

afterEach(() => {
  setAccountSession(null)
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

testChineseErrors('shows a knowledge point load failure', async (message, expected) => {
  api.getKnowledgePoint.mockRejectedValueOnce(new Error(message))
  const props = propsAt()
  const { rerender } = render(<KnowledgeTermPopover {...props} />)
  expect(await screen.findByText(expected)).toBeVisible()

  setTestLanguage('en')
  rerender(<KnowledgeTermPopover {...props} />)
  const english = message === 'Failed to fetch' ? 'Failed to fetch. Check your network connection, then try again.' : message
  expect(screen.getByText(english)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText(detail.definition)).toBeVisible()
})

describe('KnowledgeTermPopover placement', () => {
  it('prefers below when the full card fits on both sides', async () => {
    vi.stubGlobal('innerHeight', 1100)
    const card = await openAt(580)
    expect(card.style.top).toBe('608px')
    expect(card.style.maxHeight).toBe('460px')
  })

  it('flips above the term near the bottom of the viewport', async () => {
    const card = await openAt(700)
    expect(card.style.top).toBe(`${700 - 8 - CARD_HEIGHT}px`)
  })

  it.each([
    { side: 'below', top: 380 },
    { side: 'above', top: 400 },
  ])('keeps a long explanation $side the original line as it expands', async ({ side, top }) => {
    const props = propsAt(top)
    const term = props.active.range.getBoundingClientRect()
    const explanation = { id: 'e1', text: 'Long explanation. '.repeat(50), stale: false, has_previous: true }
    api.getKnowledgePoint.mockResolvedValue({ ...detail, explanation })
    renderSlotTree(({ renderSlot }) => <KnowledgeTermPopover {...props} renderSlot={renderSlot} />, { optional: false })
    const toggle = await screen.findByRole('button', { name: 'Explain in detail' })
    const card = screen.getByRole('dialog', { name: detail.term })
    const gap = () => {
      const y = parseFloat(card.style.top)
      return side === 'above' ? term.top - (y + card.offsetHeight) : y - term.bottom
    }
    await waitFor(() => expect(gap()).toBe(8))
    fireEvent.click(toggle)
    fireEvent.resize(window)
    await waitFor(() => {
      expect(card.offsetHeight).toBe(380)
      expect(gap()).toBe(8)
    })
    const body = screen.getByText(detail.definition).closest('.overflow-y-auto')
    expect(body).toHaveClass('overscroll-contain')
    expect(body).not.toContainElement(screen.getByRole('button', { name: 'More actions' }))
  })

  it('shifts the 200px card inside a landscape viewport when both sides are shorter', async () => {
    vi.stubGlobal('innerHeight', 300)
    const card = await openAt(100)
    expect(card.style.maxHeight).toBe('200px')
    expect(card.style.top).toBe('88px')
    expect(parseFloat(card.style.top) + card.offsetHeight).toBe(300 - 12)
  })

  it('tracks a moving range and closes when its text is removed', async () => {
    const props = propsAt()
    render(<KnowledgeTermPopover {...props} />)
    const card = await screen.findByRole('dialog', { name: detail.term })
    props.active.range.getBoundingClientRect = () => new DOMRect(100, 250, 80, 20)
    fireEvent.scroll(window)
    await waitFor(() => expect(card.style.top).toBe('278px'))
    props.active.range.startContainer.parentElement?.replaceChildren()
    await waitFor(() => expect(props.onClose).toHaveBeenCalled())
  })
})

it('uses Japanese for an example in a Chinese definition', async () => {
  const term = '骨骼'
  api.getKnowledgePoint.mockResolvedValueOnce({ ...detail, term, definition: '请看下面这句日语。\nこれは骨です。' })
  render(<KnowledgeTermPopover {...propsAt()} />)

  expect(await screen.findByText(term)).toHaveAttribute('lang', 'zh-CN')
  expect(screen.getByText('请看下面这句日语。')).toHaveAttribute('lang', 'zh-CN')
  expect(screen.getByText('これは骨です。')).toHaveAttribute('lang', 'ja')
})

it('shows the matched term during loading and expands a clipped definition', async () => {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(80)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(40)
  render(<KnowledgeTermPopover {...propsAt()} />)
  expect(screen.getByRole('dialog', { name: 'Matched term' })).toHaveFocus()
  expect(screen.getByText('Loading...')).toBeVisible()
  const definition = await screen.findByText(detail.definition)
  expect(definition).toHaveClass('line-clamp-2')
  fireEvent.click(screen.getByRole('button', { name: 'Show full definition' }))
  expect(definition).not.toHaveClass('line-clamp-2')
  expect(screen.queryByText('Show full definition')).toBeNull()
})

it('tabs to actions and lets the menu and editor consume their own Escape', async () => {
  const props = propsAt()
  render(<KnowledgeTermPopover {...props} />)
  const edit = await screen.findByRole('button', { name: 'Edit knowledge point' })
  const user = userEvent.setup()
  await user.tab()
  expect(edit).toHaveFocus()
  await user.tab()
  expect(screen.getByRole('button', { name: 'More actions' })).toHaveFocus()
  await user.keyboard('{Enter}{Escape}')
  expect(screen.queryByRole('menu')).toBeNull()
  await user.click(edit)
  expect(screen.getByRole('dialog', { name: 'Edit knowledge point' })).toBeVisible()
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog', { name: 'Edit knowledge point' })).toBeNull()
  expect(props.onClose).not.toHaveBeenCalled()
  expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false)
  expect(props.onClose).toHaveBeenCalledTimes(1)
})

it('keeps core learning, evidence, editing and deletion available without Vibe Study', async () => {
  const props = propsAt()
  api.explainKnowledgePoint.mockResolvedValue({ id: 'e1', text: 'Optimizer explained', stale: false, has_previous: false })
  renderSlotTree(({ renderSlot }) => <KnowledgeTermPopover {...props} renderSlot={renderSlot} />, {
    disabledPlugins: ['vibe-study'],
  })
  await settleLazyContent()
  expect(screen.queryByRole('button', { name: 'Vibe Study' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Self-test' })).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: 'Explain in detail' }))
  expect(await screen.findByText('Optimizer explained')).toBeVisible()
  expect(api.explainKnowledgePoint).toHaveBeenCalledWith('p1', expect.objectContaining({ task_id: 'task-1' }))
  expect(screen.getByText('Mastery and mistakes')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Edit knowledge point' })).toBeEnabled()
  fireEvent.click(menuItem('Delete'))
  const confirm = screen.getByRole('dialog', { name: 'Delete knowledge point' })
  expect(within(confirm).getByText(/Moves to Trash/)).toBeVisible()
  const button = within(confirm).getByRole('button', { name: 'Delete' })
  fireEvent.pointerDown(button)
  expect(props.onClose).not.toHaveBeenCalled()
  fireEvent.click(button)
  await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1))
  expect(api.deleteKnowledgePoint).toHaveBeenCalledWith('p1')
})

it('waits for the note save before navigating to the selected point', async () => {
  const props = propsAt()
  let finish!: (ok: boolean) => void
  props.saveNote.mockReturnValue(new Promise<boolean>((resolve) => { finish = resolve }))
  render(<KnowledgeTermPopover {...props} />)
  await screen.findByText(detail.definition)
  fireEvent.click(menuItem('Open in Knowledge points'))
  expect(props.saveNote).toHaveBeenCalledTimes(1)
  expect(navigate).not.toHaveBeenCalled()
  await act(async () => finish(true))
  expect(navigate).toHaveBeenCalledWith('/knowledge?point=p1')
})

it('stays on the note and explains a failed save', async () => {
  const props = propsAt()
  props.saveNote.mockResolvedValue(false)
  render(<KnowledgeTermPopover {...props} />)
  await screen.findByText(detail.definition)
  fireEvent.click(menuItem('Open in Knowledge points'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the open note. Save it, then try again.')
  expect(navigate).not.toHaveBeenCalled()
  expect(props.onClose).not.toHaveBeenCalled()
})

it('allows retry after a rejected save and cancels navigation when the card is gone', async () => {
  const props = propsAt()
  props.saveNote.mockRejectedValueOnce(new Error('offline'))
  const view = render(<KnowledgeTermPopover {...props} />)
  await screen.findByText(detail.definition)
  fireEvent.click(menuItem('Open in Knowledge points'))
  expect(await screen.findByRole('alert')).toHaveTextContent('offline')
  fireEvent.click(menuItem('Open in Knowledge points'))
  view.unmount()
  await act(async () => { await Promise.resolve() })
  expect(props.saveNote).toHaveBeenCalledTimes(2)
  expect(navigate).not.toHaveBeenCalled()
})

describe('definition attribution', () => {
  const url = 'https://en.wikipedia.org/wiki/Gradient_descent'

  it.each(['note', 'wikipedia'] as const)('links to the article for a %s suggestion', async (source) => {
    const props = propsAt()
    const suggestion = { ...detail, aliases: ['GD', '梯度下降'], source_url: url, definition_source: source }
    render(<KnowledgeTermPopover {...props} active={{ ...props.active, suggestion }} />)
    await waitFor(() => expect(screen.getByRole('dialog').style.top).not.toBe(''))
    expect(screen.getByText('Also called GD · 梯度下降')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: source === 'note' ? 'Wikipedia article' : 'Wikipedia · CC BY-SA 4.0' })
    expect(link).toHaveAttribute('href', url)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    if (source === 'note') expect(link.parentElement).toHaveTextContent('Definition from your notes · Wikipedia article')
    expect(api.getKnowledgePoint).not.toHaveBeenCalled()
  })

  it('hides the source for user-written definitions even with an article link', async () => {
    api.getKnowledgePoint.mockResolvedValueOnce({ ...detail, definition_source: 'user', source_url: url })
    await openAt(100)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.queryByText('Definition from your notes')).toBeNull()
  })

  it('labels a Japanese suggestion in its own language', async () => {
    const props = propsAt()
    const suggestion = {
      ...detail,
      term: 'ベイズ最適化',
      aliases: ['ガウス過程による最適化'],
      definition: 'ブラックボックス関数を最適化する手法。',
    }
    render(<KnowledgeTermPopover {...props} active={{ ...props.active, suggestion }} />)
    await waitFor(() => expect(screen.getByRole('dialog').style.top).not.toBe(''))
    expect(screen.getByText('ベイズ最適化')).toHaveAttribute('lang', 'ja')
    expect(screen.getByText('Also called ガウス過程による最適化')).toHaveAttribute('lang', 'ja')
    expect(screen.getByText('ブラックボックス関数を最適化する手法。')).toHaveAttribute('lang', 'ja')
  })

  it('labels the source and actions in Chinese', async () => {
    setTestLanguage('zh')
    const props = propsAt()
    const suggestion = { ...detail, aliases: [], source_url: url, definition_source: 'note' as const }
    render(<KnowledgeTermPopover {...props} active={{ ...props.active, suggestion }} />)
    await waitFor(() => expect(screen.getByRole('dialog').style.top).not.toBe(''))
    expect(screen.getByRole('link', { name: 'Wikipedia 条目' }).parentElement)
      .toHaveTextContent('定义来自你的笔记 · Wikipedia 条目')
    expect(screen.getByRole('button', { name: '加入知识点' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '忽略' })).toBeEnabled()
  })
})
