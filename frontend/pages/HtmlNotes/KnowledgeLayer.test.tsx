import '../../test/pointerEvent'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { setAccountSession } from '../../lib/accountSession'
import { setTestLanguage } from '../../test/localeI18n'
import { useRef } from 'react'
import userEvent from '@testing-library/user-event'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KnowledgeMatch, KnowledgePoint, KnowledgePointDetail } from '../../services/api/knowledgeApi'
import { ApiError } from '../../services/api'
import { KnowledgeLayer } from './KnowledgeLayer'
import { renderSlotTree, type SlotPropsBundle } from '../../test/slotHarness'

vi.mock('react-i18next', async () => (await import('../../test/localeI18n')).keyLabelMock)

let localAuthMode = true
vi.mock('../../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() { return localAuthMode },
}))

const notifySuccess = vi.fn()
const notifyInfo = vi.fn()
const notifyError = vi.fn()
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess, notifyError, notifyInfo }),
}))

const undoKnowledgeMastery = vi.fn()
const updateKnowledgePoint = vi.fn()
const matchKnowledgeText = vi.fn()
const decideKnowledgeSuggestion = vi.fn()
const getKnowledgePoint = vi.fn()
const setKnowledgeMastery = vi.fn()
const createKnowledgePoint = vi.fn()
const scanNoteSuggestions = vi.fn()
const getTaskStatus = vi.fn()
const listCourses = vi.fn()
vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: {
    scanNoteSuggestions: (...args: unknown[]) => scanNoteSuggestions(...args),
    getTaskStatus: (...args: unknown[]) => getTaskStatus(...args),
    decideKnowledgeSuggestion: (...args: unknown[]) => decideKnowledgeSuggestion(...args),
    undoKnowledgeMastery: (...args: unknown[]) => undoKnowledgeMastery(...args),
    updateKnowledgePoint: (...args: unknown[]) => updateKnowledgePoint(...args),
    createKnowledgePoint: (...args: unknown[]) => createKnowledgePoint(...args),
    matchKnowledgeText: (...args: unknown[]) => matchKnowledgeText(...args),
    getKnowledgePoint: (...args: unknown[]) => getKnowledgePoint(...args),
    setKnowledgeMastery: (...args: unknown[]) => setKnowledgeMastery(...args),
    listCourses: (...args: unknown[]) => listCourses(...args),
  },
}))

const highlights = new Map<string, { ranges: Range[] }>()
const NOTE_TEXT = 'Gradient descent tunes the learning rate.'

function point(overrides: Partial<KnowledgePoint> = {}): KnowledgePoint {
  const mastery = overrides.mastery ?? 60
  return {
    id: 'p1',
    term: 'Gradient descent',
    kind: 'concept',
    definition: 'A first-order optimizer.',
    version: 'v1',
    source_task_id: null,
    mastery,
    mastery_level: mastery >= 100 ? 'mastered' : mastery >= 60 ? 'partial' : 'low',
    mastery_source: 'computed',
    needs_attention: true,
    review_step: 0,
    next_review_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  }
}

function match(overrides: Partial<KnowledgePoint> = {}, start = 0, end = 16): KnowledgeMatch {
  const { id, term, kind, mastery, needs_attention } = point(overrides)
  return { point: { id, term, kind, mastery, needs_attention }, occurrences: [{ start, end }] }
}

function found(...matches: KnowledgeMatch[]) {
  return { point_count: matches.length, matches, suggestion_count: 0, suggestions: [] }
}

function detail(overrides: Partial<KnowledgePointDetail> = {}): KnowledgePointDetail {
  return { ...point(), answers: [], answers_truncated: false, explanation: null, explanation_unavailable: false, explaining: false, changes: [], ...overrides }
}

const openPanel = vi.fn()
const isPanelVisible = vi.fn(() => false)
const setUrlNode = vi.fn()
const onAddClose = vi.fn()

function LocationProbe() {
  const location = useLocation()
  return (
    <output data-testid="location">
      {location.pathname}{location.search}{location.hash}
    </output>
  )
}

function Harness({
  editable = false,
  toolbar = false,
  addTerm = null,
  noteVersion,
  slotProps,
}: {
  editable?: boolean
  toolbar?: boolean
  addTerm?: string | null
  noteVersion?: number
  slotProps?: SlotPropsBundle
}) {
  const ref = useRef<HTMLDivElement>(null)
  const markdownRef = useRef<HTMLDivElement>(null)
  return (
    <div ref={ref} data-testid="scroller" tabIndex={-1}>
      {toolbar && <div>Toolbar text</div>}
      <div ref={markdownRef} className={editable ? 'tiptap' : undefined}>
        <p>{NOTE_TEXT}</p>
      </div>
      <KnowledgeLayer
        scrollerRef={ref}
        rootRef={markdownRef}
        taskId="task-1"
        noteVersion={noteVersion}
        editable={editable}
        saveNote={async () => true}
        renderSlot={slotProps?.renderSlot}
        openPanel={openPanel}
        isPanelVisible={isPanelVisible}
        setUrlNode={setUrlNode}
        mobilePanel={null}
        addTerm={addTerm}
        onAddClose={onAddClose}
      />
    </div>
  )
}

beforeEach(() => {
  setAccountSession('reader')
  localAuthMode = true
  matchKnowledgeText.mockResolvedValue(found(match()))
  getKnowledgePoint.mockResolvedValue(detail())
  scanNoteSuggestions.mockReset().mockResolvedValue({ state: 'idle', job_id: null })
  getTaskStatus.mockReset().mockResolvedValue({ status: 'processing', progress: 20 })
  listCourses.mockResolvedValue([])
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal(
    'Highlight',
    class {
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
      ranges: Range[]
    },
  )
  const rect = { left: 0, right: 200, top: 0, bottom: 20, width: 200, height: 20, x: 0, y: 0 }
  Range.prototype.getClientRects = () => [rect] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => rect as DOMRect
})

afterEach(() => {
  setAccountSession(null)
  document.getSelection()?.removeAllRanges()
  highlights.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

type LayerProps = { editable?: boolean; toolbar?: boolean; addTerm?: string | null; noteVersion?: number }

async function renderLayer(props: LayerProps = {}) {
  const make = (current: LayerProps) => (slotProps: SlotPropsBundle) => (
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <Harness {...current} slotProps={slotProps} />
      <LocationProbe />
    </MemoryRouter>
  )
  const view = renderSlotTree(make(props))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500)
  })
  return {
    ...view,
    rerender(next: LayerProps) {
      view.rerender(make(next))
    },
  }
}

async function settleLazySlotActions(): Promise<void> {
  await act(async () => {
    await vi.dynamicImportSettled()
  })
}

describe('KnowledgeLayer', () => {
  it('shows a rejected suggestion scan reason and links to model settings', async () => {
    scanNoteSuggestions.mockRejectedValueOnce(
      new ApiError("Endpoint 'lab' is disabled. Enable it or choose another endpoint.", 422, 'Unprocessable Entity'),
    )

    await renderLayer()

    expect(
      await screen.findByText(/No new knowledge suggestions: Endpoint 'lab' is disabled/),
    ).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Open model settings' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/setting?section=models')
  })

  it('shows the suggestion failure without a settings link in the hosted edition', async () => {
    localAuthMode = false
    scanNoteSuggestions.mockRejectedValueOnce(
      new ApiError("Endpoint 'lab' is disabled. Enable it or choose another endpoint.", 422, 'Unprocessable Entity'),
    )

    await renderLayer()

    const message = await screen.findByText(/No new knowledge suggestions:/)
    expect(message.textContent).toBe(
      "No new knowledge suggestions: Endpoint 'lab' is disabled. Enable it or choose another endpoint.",
    )
    expect(screen.queryByRole('button', { name: 'Open model settings' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Add an API key/)).not.toBeInTheDocument()
  })

  it('translates the suggestion failure reason in Chinese', async () => {
    setTestLanguage('zh')
    scanNoteSuggestions.mockRejectedValueOnce(
      new ApiError("Endpoint 'lab' is disabled. Enable it or choose another endpoint.", 422, 'Unprocessable Entity'),
    )

    await renderLayer()

    expect(
      await screen.findByText(/没有新的知识点建议：Endpoint“lab”已停用，请启用它或选择其他 Endpoint/),
    ).toBeVisible()
  })

  it('shows an offline external Agent Provider reason in Chinese', async () => {
    setTestLanguage('zh')
    const reason =
      "The Skiplec daemon is not running at http://host.docker.internal:17890 (ConnectError). Start it on the host with 'npm run -s skiplec -- daemon start'."
    scanNoteSuggestions.mockRejectedValueOnce(
      new ApiError(reason, 503, 'Service Unavailable', reason, undefined, 'provider_unavailable'),
    )

    await renderLayer()

    const message = await screen.findByText(/没有新的知识点建议：/)
    expect(message.textContent).toContain(
      'Skiplec daemon 未在 http://host.docker.internal:17890 运行（ConnectError）。请在宿主机运行 npm run -s skiplec -- daemon start 启动它。',
    )
    expect(message.textContent).toContain('打开模型设置')
  })

  it('shows an exhausted external Agent quota from a failed scan task in Chinese', async () => {
    setTestLanguage('zh')
    scanNoteSuggestions.mockResolvedValueOnce({ state: 'running', job_id: 'job-1' })
    getTaskStatus.mockResolvedValueOnce({
      status: 'failed',
      progress: 100,
      error_message: "Agent Provider 'codex' exhausted its quota: usage limit reached.",
    })

    await renderLayer()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(22000)
    })

    const message = await screen.findByText(/没有新的知识点建议：/)
    expect(message.textContent).toContain('Agent Provider“codex”额度已用完：usage limit reached')
    expect(message.textContent).toContain('请等待额度重置，或选择其他模型')
  })

  it('keeps a dismissed suggestion failure hidden until the reason changes', async () => {
    scanNoteSuggestions.mockRejectedValueOnce(
      new ApiError('The model call failed: upstream 500', 503, 'Service Unavailable'),
    )
    const view = await renderLayer({ noteVersion: 7 })
    expect(await screen.findByText(/No new knowledge suggestions: The model call failed: upstream 500/)).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByText(/No new knowledge suggestions:/)).not.toBeInTheDocument()

    scanNoteSuggestions.mockResolvedValueOnce({ state: 'running', job_id: 'job-2' })
    getTaskStatus.mockResolvedValueOnce({
      status: 'failed',
      progress: 100,
      error_message: 'Term extraction failed for some passages: The model call failed: rate limited',
    })
    view.rerender({ noteVersion: 8 })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(22000)
    })

    expect(
      await screen.findByText(
        /No new knowledge suggestions: Term extraction failed for some passages: The model call failed: rate limited/,
      ),
    ).toBeVisible()
  })

  it('sends the visible note text for matching and highlights terms that need attention', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))

    await renderLayer()

    expect(matchKnowledgeText).toHaveBeenCalledWith(NOTE_TEXT, expect.objectContaining({ taskId: 'task-1', signal: expect.anything() }))
    expect(highlights.get('knowledge-term')?.ranges.map((range) => range.toString())).toEqual(['Gradient descent'])
  })

  it('highlights a mastered term again when its review is due', async () => {
    matchKnowledgeText.mockResolvedValue(found(match({ mastery: 100, needs_attention: true })))

    await renderLayer()

    expect(matchKnowledgeText).toHaveBeenCalled()
    expect(highlights.get('knowledge-term')?.ranges.map((range) => range.toString())).toEqual(['Gradient descent'])
  })

  it('leaves a mastered term unpainted when its review is not due', async () => {
    matchKnowledgeText.mockResolvedValue(found(match({ mastery: 100, needs_attention: false })))

    await renderLayer()

    expect(matchKnowledgeText).toHaveBeenCalled()
    expect(highlights.has('knowledge-term')).toBe(false)
    expect(screen.queryByRole('button', { name: /Highlighted terms/ })).toBeNull()
    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })
    expect(getKnowledgePoint).not.toHaveBeenCalled()
  })

  it('matches again when the page becomes visible and paints terms that now need attention', async () => {
    matchKnowledgeText.mockResolvedValueOnce(found(match({ mastery: 100, needs_attention: false })))
    await renderLayer()
    expect(highlights.has('knowledge-term')).toBe(false)

    matchKnowledgeText.mockResolvedValueOnce(found(match({ mastery: 100, needs_attention: true })))
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(matchKnowledgeText).toHaveBeenCalledTimes(2)
    expect(highlights.get('knowledge-term')?.ranges.map((range) => range.toString())).toEqual(['Gradient descent'])
  })

  it('keeps the note readable when matching fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    matchKnowledgeText.mockRejectedValue(new Error('offline'))

    await renderLayer()

    expect(highlights.has('knowledge-term')).toBe(false)
    expect(warn).toHaveBeenCalledWith('Knowledge term matching failed', expect.any(Error))
    expect(screen.getByText(NOTE_TEXT)).toBeInTheDocument()
    warn.mockRestore()
  })

  it('opens a popover with mastery and mistakes when a highlighted term is clicked', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))
    getKnowledgePoint.mockResolvedValue(
      detail({
        answers: [
          {
            id: 'a1',
            question_type: 'choice',
            stem: 'What does gradient descent minimize?',
            expected_answer: 'the loss',
            user_answer: 'the data',
            correct: false,
            grade: 'again',
            error_cause: 'misunderstanding',
            task_id: null,
            source_sentence: null,
            source_start: null,
            source_end: null,
            answered_at: '2026-12-01T00:00:00Z',
            counts_toward_mastery: true,
          },
        ],
      }),
    )
    await renderLayer()

    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })

    expect(await screen.findByRole('dialog', { name: 'Gradient descent' })).toBeInTheDocument()
    expect(getKnowledgePoint).toHaveBeenCalledWith('p1')
    expect(await screen.findByText('A first-order optimizer.')).toHaveClass('line-clamp-2')
    expect(screen.queryByText('Show full definition')).toBeNull()
    expect(screen.getByText('Last mistake')).toBeVisible()
    const summary = screen.getByText('Mastery and mistakes')
    const details = summary.closest('details') as HTMLElement
    expect(details).not.toHaveAttribute('open')
    fireEvent.click(summary)
    expect(screen.getByRole('progressbar', { name: 'Mastery' })).toHaveAttribute('aria-valuenow', '60')
    expect(within(details).getByText('What does gradient descent minimize?')).toBeInTheDocument()
    expect(within(details).getByText('Misunderstanding')).toBeInTheDocument()
    await settleLazySlotActions()
    expect(screen.getByRole('button', { name: 'Explain in detail' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Vibe Study' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Self-test' }))
    expect(openPanel).toHaveBeenCalledWith('vibe')
    expect(setUrlNode).toHaveBeenCalledWith(undefined, 'vibe')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens the term in Vibe Study and closes the popover', async () => {
    getKnowledgePoint.mockResolvedValue(detail())
    matchKnowledgeText.mockResolvedValue(found(match()))
    await renderLayer()
    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })
    await screen.findByRole('dialog', { name: 'Gradient descent' })
    await settleLazySlotActions()

    fireEvent.click(screen.getByRole('button', { name: 'Vibe Study' }))

    expect(openPanel).toHaveBeenLastCalledWith('vibe')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('ignores clicks outside highlighted terms', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))
    await renderLayer()

    fireEvent.click(screen.getByTestId('scroller'), { clientX: 900, clientY: 900 })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(getKnowledgePoint).not.toHaveBeenCalled()
  })

  it('removes the highlight on marking a term mastered and restores it on undo', async () => {
    matchKnowledgeText.mockResolvedValueOnce(found(match()))
    getKnowledgePoint.mockResolvedValue(detail())
    const undo = { before: { mastery: 50 }, after: { mastery: 100 } }
    setKnowledgeMastery.mockResolvedValue({ ...point({ mastery: 100, needs_attention: false }), undo })
    undoKnowledgeMastery.mockResolvedValue(point())
    await renderLayer()
    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Reset to not mastered' })).toBeNull()
    const markMastered = screen.getByRole('menuitem', { name: 'Mark as mastered' })
    matchKnowledgeText.mockResolvedValue(found(match({ mastery: 100, needs_attention: false })))

    fireEvent.click(markMastered)

    await waitFor(() => expect(setKnowledgeMastery).toHaveBeenCalledWith('p1', 'mark_mastered'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    await waitFor(() => expect(highlights.has('knowledge-term')).toBe(false))
    expect(notifySuccess).toHaveBeenCalledWith('Marked as mastered', 'Gradient descent', true, expect.objectContaining({ label: 'Undo' }))
    matchKnowledgeText.mockResolvedValue(found(match()))
    await act(async () => { await notifySuccess.mock.calls[0][3].onClick() })
    expect(undoKnowledgeMastery).toHaveBeenCalledWith('p1', undo)
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(highlights.get('knowledge-term')?.ranges.map(String)).toEqual(['Gradient descent'])
  })

  it('offers only reset when the term became mastered after the scan', async () => {
    getKnowledgePoint.mockResolvedValue(detail({ mastery: 100, mastery_level: 'mastered', needs_attention: false }))
    await renderLayer()
    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }))

    expect(screen.getByRole('menuitem', { name: 'Reset to not mastered' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Mark as mastered' })).toBeNull()
  })

  it('shows the server error and keeps the popover open when an override fails', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))
    getKnowledgePoint.mockResolvedValue(detail())
    setKnowledgeMastery.mockRejectedValue(new Error('Knowledge point not found'))
    await renderLayer()
    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Reset to not mastered' })).toBeNull()
    const markMastered = screen.getByRole('menuitem', { name: 'Mark as mastered' })

    fireEvent.click(markMastered)

    expect(await screen.findByText(/^Knowledge point not found\. Refresh the page/)).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it.each(['hover', 'click', 'touch', 'Alt+K', 'button'])('opens by %s and returns focus and selection on Escape', async (via) => {
    await renderLayer()
    const scroller = screen.getByTestId('scroller')
    const shortcut = within(scroller).getByRole('button', { name: 'Highlighted terms (Alt+K)' })
    const opener = via === 'button' ? shortcut : scroller
    opener.focus()
    const selection = document.getSelection()
    if (!selection) throw new Error('Missing document selection')
    const text = screen.getByText(NOTE_TEXT).childNodes[0]
    const start = via === 'Alt+K' ? 8 : 1
    selection.setBaseAndExtent(text, start, text, via === 'hover' ? 1 : 5)
    const coords = { clientX: 20, clientY: 10 }
    if (via === 'hover') {
      fireEvent.pointerMove(scroller, { ...coords, pointerType: 'mouse' })
      await act(async () => { await vi.advanceTimersByTimeAsync(350) })
    } else if (via === 'Alt+K') {
      fireEvent.keyDown(document, { code: 'KeyK', altKey: true })
    } else if (via === 'button') {
      fireEvent.click(shortcut)
    } else {
      fireEvent.pointerDown(scroller, { ...coords, pointerType: via === 'touch' ? 'touch' : 'mouse' })
      fireEvent.click(scroller, coords)
    }

    const card = await screen.findByRole('dialog', { name: 'Gradient descent' })
    expect(via === 'hover' ? scroller : card).toHaveFocus()
    selection.removeAllRanges()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(opener).toHaveFocus()
    expect(selection.anchorNode).toBe(text)
    expect(selection.anchorOffset).toBe(via === 'hover' ? 16 : start)
    expect(selection.focusOffset).toBe(via === 'hover' ? 16 : 5)
  })

  it('collapses the reading selection after the current term on Escape', async () => {
    await renderLayer()
    const scroller = screen.getByTestId('scroller')
    scroller.focus()
    const selection = document.getSelection()
    if (!selection) throw new Error('Missing document selection')
    const text = screen.getByText(NOTE_TEXT).childNodes[0]
    selection.setBaseAndExtent(text, 1, text, 1)
    const coords = { clientX: 20, clientY: 10 }
    fireEvent.pointerDown(scroller, { ...coords, pointerType: 'mouse' })
    fireEvent.click(scroller, coords)
    await screen.findByRole('dialog', { name: 'Gradient descent' })
    selection.removeAllRanges()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(selection.anchorNode).toBe(text)
    expect(selection.anchorOffset).toBe(16)
    expect(selection.focusOffset).toBe(16)
  })

  it('returns the editor caret to where it was on Escape', async () => {
    await renderLayer({ editable: true })
    const scroller = screen.getByTestId('scroller')
    scroller.focus()
    const selection = document.getSelection()
    if (!selection) throw new Error('Missing document selection')
    const text = screen.getByText(NOTE_TEXT).childNodes[0]
    selection.setBaseAndExtent(text, 3, text, 3)
    const coords = { clientX: 20, clientY: 10 }
    fireEvent.mouseDown(scroller, { ...coords, pointerType: 'mouse' })
    fireEvent.click(scroller, coords)
    await screen.findByRole('dialog', { name: 'Gradient descent' })
    selection.removeAllRanges()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(selection.anchorNode).toBe(text)
    expect(selection.anchorOffset).toBe(3)
    expect(selection.focusOffset).toBe(3)
  })

  it('returns to the original opener after stepping through multiple terms', async () => {
    const second = { id: 'p2', term: 'learning rate' }
    matchKnowledgeText.mockResolvedValue(found(match(), match(second, 27, 40)))
    getKnowledgePoint.mockResolvedValueOnce(detail()).mockResolvedValueOnce(detail(second))
    await renderLayer()
    const opener = screen.getByRole('button', { name: /Highlighted terms/ })
    opener.focus()
    fireEvent.keyDown(opener, { code: 'KeyK', altKey: true })
    expect(await screen.findByRole('dialog', { name: 'Gradient descent' })).toHaveFocus()
    fireEvent.keyDown(document, { code: 'KeyK', altKey: true })
    expect(await screen.findByRole('dialog', { name: 'learning rate' })).toHaveFocus()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(opener).toHaveFocus()
  })

  it('pins a hovered card on pointer down and dismisses it on outside press', async () => {
    await renderLayer()
    const scroller = screen.getByTestId('scroller')
    fireEvent.pointerMove(scroller, { pointerType: 'mouse', clientX: 20, clientY: 10 })
    await act(async () => { await vi.advanceTimersByTimeAsync(350) })
    const card = screen.getByRole('dialog')
    fireEvent.pointerLeave(scroller)
    fireEvent.pointerOver(card)
    fireEvent.pointerDown(card)
    fireEvent.pointerLeave(card)
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(card).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(card).not.toBeInTheDocument()
  })

  it('edits an empty definition in place and refreshes the note matches', async () => {
    getKnowledgePoint.mockResolvedValue(detail({ definition: '' }))
    await renderLayer()
    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })
    const card = screen.getByRole('dialog')
    expect(await screen.findByText('No definition yet.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Write a definition' }))
    const field = screen.getByLabelText('Definition (optional)')
    fireEvent.pointerDown(field)
    fireEvent.change(field, { target: { value: 'Updated' } })
    getKnowledgePoint.mockResolvedValue(detail({ definition: 'Updated', version: 'v2' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await within(card).findByText('Updated')).toBeVisible()
    expect(updateKnowledgePoint).toHaveBeenCalledWith('p1', { definition: 'Updated', base_version: 'v1' })
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(matchKnowledgeText).toHaveBeenCalledTimes(2)
    expect(card).toBeInTheDocument()
  })

  it('ignores a slow response that arrives after a newer scan', async () => {
    let resolveOld: (value: ReturnType<typeof found>) => void = () => undefined
    matchKnowledgeText.mockImplementationOnce(() => new Promise((resolve) => (resolveOld = resolve)))
    matchKnowledgeText.mockResolvedValueOnce(found(match({ id: 'new' }, 0, 8)))
    await renderLayer()

    // The note text changes while the first request is still in flight.
    const paragraph = screen.getByText(NOTE_TEXT)
    act(() => {
      paragraph.textContent = `${NOTE_TEXT} More.`
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(highlights.get('knowledge-term')?.ranges.map((range) => range.toString())).toEqual(['Gradient'])

    await act(async () => {
      resolveOld(found(match({ id: 'old' }, 0, 16)))
    })

    expect(highlights.get('knowledge-term')?.ranges.map((range) => range.toString())).toEqual(['Gradient'])
  })

  it('clears highlights when the note unmounts', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))
    const view = await renderLayer()
    expect(highlights.has('knowledge-term')).toBe(true)

    view.unmount()

    expect(highlights.has('knowledge-term')).toBe(false)
  })

  it('scans only the markdown root, not other content in the scroller', async () => {
    matchKnowledgeText.mockResolvedValue(found())

    await renderLayer({ toolbar: true })

    expect(matchKnowledgeText).toHaveBeenCalledWith(NOTE_TEXT, expect.anything())
  })

  it('waits for editing to pause before matching again', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))
    await renderLayer({ editable: true })
    expect(matchKnowledgeText).toHaveBeenCalledTimes(1)

    act(() => {
      screen.getByText(NOTE_TEXT).textContent = `${NOTE_TEXT} More.`
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(matchKnowledgeText).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700)
    })
    expect(matchKnowledgeText).toHaveBeenCalledTimes(2)
  })

  it('does not post again while the visible text is unchanged', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))
    await renderLayer({ editable: true })

    act(() => {
      screen.getByText(NOTE_TEXT).parentElement?.appendChild(document.createElement('span'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })

    expect(matchKnowledgeText).toHaveBeenCalledTimes(1)
    expect(highlights.has('knowledge-term')).toBe(true)
  })

  it('stops matching while the user has neither knowledge points nor suggestions', async () => {
    matchKnowledgeText.mockResolvedValue(found())
    await renderLayer({ editable: true })

    act(() => {
      screen.getByText(NOTE_TEXT).textContent = `${NOTE_TEXT} More.`
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })

    expect(matchKnowledgeText).toHaveBeenCalledTimes(1)
  })

  it('skips matching with a console notice when the text exceeds the server limit', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    matchKnowledgeText.mockResolvedValue(found(match()))
    const view = render(<Harness />)
    const long = 'a'.repeat(500_001)
    act(() => {
      within(view.container).getByText(NOTE_TEXT).textContent = long
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })

    expect(matchKnowledgeText).not.toHaveBeenCalledWith(long, expect.anything())
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('500000'))
    expect(highlights.has('knowledge-term')).toBe(false)
    warn.mockRestore()
  })

  it('keeps the editor click free of the popover while text is selected', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))
    getKnowledgePoint.mockResolvedValue(detail())
    await renderLayer({ editable: true })
    window.getSelection()?.selectAllChildren(screen.getByText(NOTE_TEXT))

    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    window.getSelection()?.removeAllRanges()
  })

  it('keeps the editor click free of the popover after a drag', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))
    getKnowledgePoint.mockResolvedValue(detail())
    await renderLayer({ editable: true })

    fireEvent.mouseDown(screen.getByTestId('scroller'), { clientX: 120, clientY: 10 })
    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens the popover from the editor on a plain click', async () => {
    matchKnowledgeText.mockResolvedValue(found(match()))
    getKnowledgePoint.mockResolvedValue(detail())
    await renderLayer({ editable: true })

    fireEvent.mouseDown(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })
    fireEvent.click(screen.getByTestId('scroller'), { clientX: 20, clientY: 10 })

    expect(await screen.findByRole('dialog', { name: 'Gradient descent' })).toBeInTheDocument()
  })

  describe('adding a selection as a knowledge point', () => {
    it('opens the dialog with the selected text as the term and creates the point', async () => {
      matchKnowledgeText.mockResolvedValue(found())
      createKnowledgePoint.mockResolvedValue(point({ term: 'learning rate' }))
      await renderLayer({ editable: true, addTerm: 'learning rate' })

      const dialog = screen.getByRole('dialog', { name: 'Add knowledge point' })
      expect(within(dialog).getByLabelText('Term')).toHaveValue('learning rate')
      fireEvent.change(within(dialog).getByLabelText('Definition (optional)'), { target: { value: 'Step size' } })
      matchKnowledgeText.mockClear()
      matchKnowledgeText.mockResolvedValue(found(match({ term: 'learning rate' }, 27, 40)))
      fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))

      await waitFor(() =>
        expect(createKnowledgePoint).toHaveBeenCalledWith({
          term: 'learning rate',
          kind: 'concept',
          definition: 'Step size',
          source_task_id: 'task-1',
          submission_id: expect.any(String),
        }),
      )
      await waitFor(() => expect(onAddClose).toHaveBeenCalled())
      // The note is matched again, so the new term gets highlighted where it appears.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
      })
      expect(matchKnowledgeText).toHaveBeenCalledWith(NOTE_TEXT, expect.anything())
      expect(highlights.get('knowledge-term')?.ranges.map((range) => range.toString())).toEqual(['learning rate'])
    })

    it('keeps the dialog open and shows the server message when creation fails', async () => {
      matchKnowledgeText.mockResolvedValue(found())
      createKnowledgePoint.mockRejectedValue(new ApiError('Term is too long', 422, 'Unprocessable'))
      await renderLayer({ editable: true, addTerm: 'learning rate' })

      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Add' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('Term is too long')
      expect(onAddClose).not.toHaveBeenCalled()
    })

    it('closes without creating anything when cancelled', async () => {
      matchKnowledgeText.mockResolvedValue(found())
      await renderLayer({ editable: true, addTerm: 'learning rate' })

      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))

      expect(onAddClose).toHaveBeenCalled()
      expect(createKnowledgePoint).not.toHaveBeenCalled()
    })

    it('shows no dialog without a pending selection', async () => {
      matchKnowledgeText.mockResolvedValue(found())
      await renderLayer({ editable: true })

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })
})

describe('suggestion decisions', () => {
  const suggestion = point({ definition_source: 'note' })
  const pending = {
    ...found(), suggestion_count: 1, suggestions: [{ suggestion, occurrences: match().occurrences }],
  }
  async function open() {
    matchKnowledgeText.mockResolvedValue(pending)
    await renderLayer()
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    await user.keyboard('{Alt>}k{/Alt}')
    expect(highlights.get('knowledge-suggestion')?.ranges.map(String)).toEqual([suggestion.term])
    expect(highlights.has('knowledge-term')).toBe(false)
    expect(getKnowledgePoint).not.toHaveBeenCalled()
    return { user, card: screen.getByRole('dialog', { name: suggestion.term }) }
  }

  it('accepts by keyboard and keeps focus inside the same card with the formal highlight', async () => {
    const { user, card } = await open()
    getKnowledgePoint.mockResolvedValue(detail({ definition_source: 'note' }))
    matchKnowledgeText.mockResolvedValue(found(match()))
    decideKnowledgeSuggestion.mockResolvedValue({ suggestion_id: 'p1', state: 'accepted', point: suggestion })
    await user.tab()
    expect(screen.getByRole('button', { name: 'Add to knowledge points' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(decideKnowledgeSuggestion).toHaveBeenCalledWith('p1', 'accept')
    expect(await within(card).findByRole('button', { name: 'Edit knowledge point' })).toBeVisible()
    expect(card).toHaveFocus()
    expect(within(card).getByText('Definition from your notes')).toBeVisible()
    expect(highlights.has('knowledge-suggestion')).toBe(false)
    expect(highlights.get('knowledge-term')?.ranges.map(String)).toEqual([suggestion.term])
  })

  it('ignores by keyboard and keeps Undo available across an offline restore', async () => {
    const { user, card } = await open()
    matchKnowledgeText.mockResolvedValue(found())
    decideKnowledgeSuggestion.mockResolvedValueOnce({ suggestion_id: 'p1', state: 'ignored', point: null })
    await user.tab()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Ignore' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(decideKnowledgeSuggestion).toHaveBeenCalledWith('p1', 'ignore')
    expect(card).not.toBeInTheDocument()
    expect(highlights.has('knowledge-suggestion')).toBe(false)
    expect(notifySuccess).toHaveBeenCalledWith('Ignored', suggestion.term, true, expect.objectContaining({ label: 'Undo' }))
    decideKnowledgeSuggestion.mockRejectedValueOnce(new Error('offline'))
    await act(async () => { await notifySuccess.mock.calls[0][3].onClick() })
    expect(notifyError).toHaveBeenCalledWith('Could not undo', expect.any(String), false, expect.objectContaining({ label: 'Undo' }))
    matchKnowledgeText.mockResolvedValue(pending)
    decideKnowledgeSuggestion.mockResolvedValueOnce({ suggestion_id: 'p1', state: 'suggested', point: null })
    await act(async () => { await notifyError.mock.calls[0][3].onClick() })
    expect(decideKnowledgeSuggestion).toHaveBeenLastCalledWith('p1', 'restore')
    expect(highlights.get('knowledge-suggestion')?.ranges.map(String)).toEqual([suggestion.term])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the confirmed decision if re-matching fails', async () => {
    const { user, card } = await open()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    decideKnowledgeSuggestion.mockResolvedValueOnce({ suggestion_id: 'p1', state: 'accepted', point: suggestion })
    matchKnowledgeText.mockRejectedValueOnce(new Error('offline'))
    await user.click(within(card).getByRole('button', { name: 'Add to knowledge points' }))
    expect(await within(card).findByRole('button', { name: 'Edit knowledge point' })).toBeVisible()
    expect(highlights.get('knowledge-term')?.ranges.map(String)).toEqual([suggestion.term])
    expect(highlights.has('knowledge-suggestion')).toBe(false)
    expect(warn).toHaveBeenCalledWith('Knowledge term matching failed', expect.any(Error))
    warn.mockRestore()
  })

  it.each([404, 409])('explains a stale decision and re-matches on %i', async (status) => {
    const { user, card } = await open()
    decideKnowledgeSuggestion.mockRejectedValueOnce(new ApiError('changed', status, 'Conflict'))
    matchKnowledgeText.mockResolvedValue(found())
    await user.click(within(card).getByRole('button', { name: 'Ignore' }))
    expect(notifyInfo).toHaveBeenCalledWith('This suggestion was already handled elsewhere.', suggestion.term)
    expect(card).not.toBeInTheDocument()
    expect(matchKnowledgeText).toHaveBeenCalledTimes(2)
    expect(highlights.has('knowledge-suggestion')).toBe(false)
  })

  it('disables both actions while saving and allows retry after failure', async () => {
    const { user, card } = await open()
    let fail!: (error: Error) => void
    decideKnowledgeSuggestion.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const add = within(card).getByRole('button', { name: 'Add to knowledge points' })
    await user.click(add)
    expect(add).toBeDisabled()
    expect(within(card).getByRole('button', { name: 'Ignore' })).toBeDisabled()
    await act(async () => { fail(new Error('temporarily unavailable')) })
    expect(within(card).getByRole('alert')).toHaveTextContent('temporarily unavailable')
    expect(add).toBeEnabled()
    matchKnowledgeText.mockResolvedValue(found(match()))
    decideKnowledgeSuggestion.mockResolvedValueOnce({ suggestion_id: 'p1', state: 'accepted', point: suggestion })
    await user.click(add)
    expect(await within(card).findByRole('button', { name: 'Edit knowledge point' })).toBeVisible()
  })
})
