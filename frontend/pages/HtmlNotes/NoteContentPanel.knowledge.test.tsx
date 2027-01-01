import { createRef } from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/core'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import { NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel } from './NoteContentPanel'
import { renderSlotTree, settleLazyContent } from '../../test/slotHarness'

vi.mock('@panzoom/panzoom', () => ({ default: vi.fn(() => ({ destroy: vi.fn(), zoomWithWheel: vi.fn() })) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const { api } = vi.hoisted(() => ({
  api: {
    matchKnowledgeText: vi.fn(),
    createKnowledgePoint: vi.fn(),
    listCourses: vi.fn(async () => []),
    listNoteHighlights: vi.fn(async () => ({ highlights: [] })),
    scanNoteSuggestions: vi.fn(async () => ({ state: 'idle', job_id: null })),
  },
}))
vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: api,
  }
})
vi.mock('../../components/AuthImage', () => ({
  AuthImage: ({ onAuthError: _onAuthError, ...props }: Record<string, unknown>) => <img {...props} />,
}))
vi.mock('./GeneratingNotePanel', () => ({ GeneratingNotePanel: () => null }))

const NOTE = ['# Lecture', '', 'Entropy counts microstates.', '', 'Last paragraph.'].join('\n')

async function renderNote(taskId = 'task-1') {
  const editorRef = createRef<TiptapEditorRef>()
  const props = {
    selectedNote: {
      id: `${taskId}-note.md`,
      title: 'Test',
      htmlContent: '',
      chats: [],
      createdAt: new Date(),
      hasRecording: false,
      hasSlides: false,
      hasSubtitle: false,
      isExpanded: true,
      taskId,
      fileName: 'note.md',
      noteType: 'markdown' as const,
    },
    selectedNoteId: `${taskId}-note.md`,
    selectedGeneratingNote: undefined,
    selectedGeneratingNoteId: null,
    noteContentData: { task_id: taskId, format: 'markdown', content: NOTE, version: 7, updated_at: null },
    loadingNoteContent: false,
    noteContentError: null,
    isNoteEditEnabled: true,
    imageDescriptions: { slides: null, frames: null },
    retrySelection: null,
    iframeRef: { current: null },
    tiptapEditorRef: editorRef,
    onRetryModelSelect: vi.fn(),
    onRetryStage: vi.fn(),
    onFailedImagesUpdate: vi.fn(),
    onSkipFailedAndGenerate: vi.fn(),
    onEditorTextSelect: vi.fn(),
    onNoteContentDataChange: vi.fn(),
    onClearMarkdownCache: vi.fn(),
    onAddToChat: vi.fn(),
    onRetryLoadNoteContent: vi.fn(),
    pdfEntries: [],
    mineruBlocks: [],
    onMineruBlockHover: vi.fn(),
    onMineruBlockClick: vi.fn(),
  }
  const utils = renderSlotTree((slotProps) => (
    <NotificationProvider>
      <NoteContentPanel
        {...props}
        renderSlot={slotProps.renderSlot}
        openPanel={vi.fn()}
        isPanelVisible={() => false}
        setUrlNode={vi.fn()}
        mobilePanel={null}
      />
    </NotificationProvider>
  ))
  // The knowledge layer that owns the dialog is a lazy chunk.
  await settleLazyContent()
  return { ...utils, editorRef }
}

function proseEditor(container: HTMLElement): Editor {
  return (container.querySelector('.tiptap') as unknown as { editor: Editor }).editor
}

function selectText(editor: Editor, text: string): void {
  let from = -1
  editor.state.doc.descendants((node, pos) => {
    if (from < 0 && node.isText && node.text?.includes(text)) from = pos + (node.text?.indexOf(text) ?? 0)
    return from < 0
  })
  act(() => {
    editor.commands.setTextSelection({ from, to: from + text.length })
  })
  const root = editor.view.dom
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node && !node.textContent?.includes(text)) node = walker.nextNode()
  if (node?.textContent) {
    const start = node.textContent.indexOf(text)
    const range = document.createRange()
    range.setStart(node, start)
    range.setEnd(node, start + text.length)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.mouseUp(root)
  }
}

describe('Save as knowledge point from the note selection toolbar', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // jsdom lays nothing out; ProseMirror and the bubble menu measure the selection with these.
    const rect = new DOMRect(100, 100, 160, 20)
    const selectionRects = Object.assign([rect], { item: (index: number) => rect })
    Range.prototype.getClientRects = () => selectionRects as unknown as DOMRectList
    Range.prototype.getBoundingClientRect = () => rect
    vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')
    vi.stubGlobal('fetch', vi.fn())
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
        observe() {
          this.callback([{ isIntersecting: true }])
        }
        disconnect() {}
      },
    )
    api.matchKnowledgeText.mockResolvedValue({ point_count: 0, matches: [] })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('anchors a learning card to selected text without writing a knowledge point or changing the note', async () => {
    const { container, editorRef } = await renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    const original = editor.getHTML()
    selectText(editor, 'Entropy counts')
    fireEvent.click(await screen.findByRole('button', { name: 'Ask Vibe' }))
    expect(api.createKnowledgePoint).not.toHaveBeenCalled()
    expect(editor.getHTML()).toBe(original)
  })

  it('offers the action for a selection and opens the dialog with the selected text as the term', async () => {
    const { container, editorRef } = await renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Save as knowledge point' })).not.toBeInTheDocument()

    selectText(proseEditor(container), 'Entropy counts')
    fireEvent.click(await screen.findByRole('button', { name: 'Save as knowledge point' }))

    const dialog = await screen.findByRole('dialog', { name: 'Add knowledge point' })
    expect(within(dialog).getByLabelText('Term')).toHaveValue('Entropy counts')
  })

  it('opens the floating bar for formatting and knowledge capture together', async () => {
    const { container, editorRef } = await renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    selectText(editor, 'Entropy')
    const selectionToolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    expect(within(selectionToolbar).getByRole('button', { name: 'Save as knowledge point' })).toBeInTheDocument()
    fireEvent.click(within(selectionToolbar).getByRole('button', { name: 'Format' }))
    const toolbar = await screen.findByRole('toolbar', { name: 'Formatting' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Bold (Ctrl+B)' }))
    expect(editor.getHTML()).toContain('<strong>Entropy</strong> counts')
    expect(within(toolbar).getByRole('button', { name: 'Bold (Ctrl+B)' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(toolbar).getByRole('button', { name: 'More formatting options' }))
    expect(within(toolbar).getByRole('button', { name: 'Heading 2' })).toBeInTheDocument()
    window.getSelection()?.removeAllRanges()
    fireEvent(document, new Event('selectionchange'))
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument())
    expect(screen.queryByRole('toolbar', { name: 'Formatting' })).not.toBeInTheDocument()
  })

  it('creates the point from the dialog and closes it', async () => {
    api.createKnowledgePoint.mockResolvedValue({ id: 'p1' })
    const { container, editorRef } = await renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    selectText(proseEditor(container), 'microstates')
    fireEvent.click(await screen.findByRole('button', { name: 'Save as knowledge point' }))

    const dialog = await screen.findByRole('dialog', { name: 'Add knowledge point' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))

    await waitFor(() =>
      expect(api.createKnowledgePoint).toHaveBeenCalledWith({
        term: 'microstates',
        kind: 'concept',
        definition: undefined,
        submission_id: expect.any(String),
        source_task_id: 'task-1',
      }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})
