import { createRef, forwardRef, useImperativeHandle } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel as Panel } from './NoteContentPanel'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import { renderSlotTree, type SlotPropsBundle } from '../../test/slotHarness'
import { DEFAULT_TOOLBAR_PREFERENCES, toolbarPreferencesStorageKey } from '../../lib/toolbarPreferences'
import { resetToolbarPreferencesStore } from '../../hooks/useToolbarPreferences'
import { registerVibeSelectionHandler } from '../../lib/vibeSelectionBridge'
import '../../test/pointerEvent'

function NoteContentPanel(props: React.ComponentProps<typeof Panel>) {
  return (
    <NotificationProvider>
      <Panel {...props} />
    </NotificationProvider>
  )
}

vi.mock('@panzoom/panzoom', () => ({ default: vi.fn(() => ({ destroy: vi.fn(), zoomWithWheel: vi.fn() })) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? '')) : key,
  }),
}))

const matchKnowledgeText = vi.hoisted(() => vi.fn())
const blockClick = vi.hoisted(() => vi.fn())
vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: {
      listNoteHighlights: vi.fn().mockResolvedValue({ highlights: [] }),
      listCourses: vi.fn().mockResolvedValue([]),
      matchKnowledgeText,
      getToolbarPreferences: vi.fn().mockResolvedValue({ preferences: null }),
      saveToolbarPreferences: vi.fn(async (document: unknown) => ({ preferences: document })),
      regenerateChapterStream: vi.fn(),
    },
  }
})

vi.mock('../../components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content, onPreviewImage: _onPreviewImage }: { content: string; onPreviewImage?: unknown }) =>
    content === 'failed-image' ? (
      <div data-testid="readonly-markdown">
        <p>
          Before{' '}
          <span
            role="alert"
            data-image-load-failure=""
            data-image-replacement=""
            data-image-src="https://example.org/api/html_notes/task/note-1/file/slides_img/page_001.png"
            data-image-alt="Figure one"
          >
            Failed to load image<span>Figure one</span>
          </span>{' '}
          after
        </p>
      </div>
    ) : content === 'failed-blocks' ? (
      <div
        data-testid="readonly-markdown"
        dangerouslySetInnerHTML={{
          __html:
            '<p>Alpha paragraph one.</p>\n<ul><li>item one</li>\n<li>item two</li></ul>\n<table><tbody><tr><td>left</td><td>right</td></tr></tbody></table>\n<p><span role="alert" data-image-load-failure="" data-image-replacement="" data-image-src="https://example.org/api/html_notes/task/note-1/file/slides_img/page_001.png" data-image-alt="Figure one">Failed to load image</span></p>\n<p>Omega paragraph end.</p>',
        }}
      />
    ) : (
      <div data-testid="readonly-markdown" className="markdown-renderer">
      {content.split('\n\n').map((block, index) => {
        if (block.startsWith('- ')) {
          return (
            <ul key={index}>
              {block.split('\n').map((item) => (
                <li key={item}>{item.slice(2)}</li>
              ))}
            </ul>
          )
        }
        if (block.startsWith('![')) return <img key={index} alt="" />
        return (
          <p key={index} onClick={blockClick}>
            {block}
          </p>
        )
      })}
    </div>
    ),
}))

vi.mock('../../components/TiptapEditor', () => ({
  TiptapEditor: forwardRef(function MockTiptapEditor(_props: unknown, ref) {
    useImperativeHandle(ref, () => ({
      getEditor: () => null,
      getHTML: () => '',
      getJSON: () => ({ type: 'doc', content: [] }),
      getText: () => '',
      setContent: () => undefined,
      focus: () => undefined,
      save: async () => true,
      getSaveStatus: () => 'idle',
      savedMarkdown: () => null,
      markdown: () => '',
      replaceMatches: () => false,
      insertBelowSelection: () => undefined,
      selectedParagraph: () => null,
      replaceParagraph: async () => ({ status: 'unavailable' as const }),
    }))
    return <div data-testid="tiptap-editor" />
  }),
}))
vi.mock('./GeneratingNotePanel', () => ({ GeneratingNotePanel: () => null }))

const NOTE = '# Toolbar note\n\nSelect these words for the toolbar.'

function rect(): DOMRect {
  return {
    x: 100,
    y: 100,
    width: 160,
    height: 20,
    top: 100,
    left: 100,
    right: 260,
    bottom: 120,
    toJSON: () => ({}),
  } as DOMRect
}

function props(overrides: Record<string, unknown> = {}) {
  const editorRef = createRef<TiptapEditorRef>()
  const onAddToChat = vi.fn()
  const value = {
    selectedNote: {
      id: 'note-1-note.md',
      title: 'Toolbar note',
      htmlContent: '',
      createdAt: new Date(),
      hasRecording: false,
      hasSlides: false,
      hasSubtitle: false,
      taskId: 'note-1',
      fileName: 'note.md',
      noteType: 'markdown' as const,
    },
    selectedNoteId: 'note-1-note.md',
    selectedGeneratingNote: undefined,
    selectedGeneratingNoteId: null,
    noteContentData: { task_id: 'note-1', format: 'markdown', content: NOTE, version: 1, updated_at: null },
    loadingNoteContent: false,
    noteContentError: null,
    isNoteEditEnabled: false,
    imageDescriptions: { slides: null, frames: null },
    retrySelection: null,
    defaultModel: '',
    provider: 'openai',
    iframeRef: createRef<HTMLIFrameElement>(),
    tiptapEditorRef: editorRef,
    onRetryModelSelect: vi.fn(),
    onRetryStage: vi.fn(),
    onFailedImagesUpdate: vi.fn(),
    onSkipFailedAndGenerate: vi.fn(),
    onEditorTextSelect: vi.fn(),
    onNoteContentDataChange: vi.fn(),
    onClearMarkdownCache: vi.fn(),
    onAddToChat,
    onRetryLoadNoteContent: vi.fn(),
    pdfEntries: [],
    mineruBlocks: [],
    onMineruBlockHover: vi.fn(),
    onMineruBlockClick: vi.fn(),
    setSelectedNoteId: vi.fn(),
    ...overrides,
  }
  return { props: value, onAddToChat, editorRef }
}

function selectWords(root: HTMLElement, phrase = 'these words'): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node && !node.textContent?.includes(phrase)) node = walker.nextNode()
  if (!node?.textContent) throw new Error('phrase not found')
  const start = node.textContent.indexOf(phrase)
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, start + phrase.length)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  fireEvent.mouseUp(root)
}

function stubCopyCommand() {
  const data = new Map<string, string>()
  const clipboardData = {
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
    clearData: () => data.clear(),
  }
  document.execCommand = (command) => {
    if (command !== 'copy') return false
    const start = document.getSelection()!.getRangeAt(0).startContainer
    fireEvent.copy(start instanceof Element ? start : start.parentElement!, { clipboardData })
    return true
  }
  return clipboardData
}

describe('NoteContentPanel shared toolbar', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetToolbarPreferencesStore('alice')
    window.localStorage.clear()
    matchKnowledgeText.mockResolvedValue({ point_count: 0, matches: [] })
    expect(matchKnowledgeText).toBeDefined()
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => Object.assign([rect()], { item: (index: number) => (index === 0 ? rect() : null) }),
    })
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => rect() })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    })
  })
  afterEach(() => {
    window.getSelection()?.removeAllRanges()
    Reflect.deleteProperty(document, 'execCommand')
    vi.unstubAllGlobals()
  })

  it('offers Ask Vibe, knowledge capture, chat context and copy for a read-only selection', async () => {
    const { props: noteProps, onAddToChat } = props()
    const renderPanel = (value: Record<string, unknown>) =>
      renderSlotTree((slotProps) => (
        <NoteContentPanel
          {...value}
          renderSlot={slotProps.renderSlot}
          openPanel={vi.fn()}
          isPanelVisible={() => false}
          setUrlNode={vi.fn()}
          mobilePanel={null}
        />
      ))
    const view = renderPanel(noteProps)
    const body = await screen.findByTestId('readonly-markdown')
    const surface = body.parentElement!.parentElement!

    selectWords(surface)
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    expect(await within(toolbar).findByRole('button', { name: 'Ask Vibe' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Add to Chat' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Save as knowledge point' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Copy' })).toBeInTheDocument()
    expect(within(toolbar).queryByRole('button', { name: 'Format' })).not.toBeInTheDocument()
    expect(within(toolbar).queryByRole('button', { name: 'Translate passage' })).not.toBeInTheDocument()

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Ask Vibe' }))
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Selection toolbar' })).not.toBeInTheDocument())

    selectWords(surface)
    fireEvent.click(
      within(await screen.findByRole('toolbar', { name: 'Selection toolbar' })).getByRole('button', {
        name: 'Save as knowledge point',
      }),
    )
    const dialog = await screen.findByRole('dialog', { name: 'Add knowledge point' })
    expect(within(dialog).getByLabelText('Term')).toHaveValue('these words')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())

    view.unmount()
    const view2 = renderPanel(noteProps)
    const body2 = await screen.findByTestId('readonly-markdown')
    const surface2 = body2.parentElement!.parentElement!
    selectWords(surface2)
    fireEvent.click(
      within(await screen.findByRole('toolbar', { name: 'Selection toolbar' })).getByRole('button', {
        name: 'Add to Chat',
      }),
    )
    expect(onAddToChat).toHaveBeenCalledWith(expect.objectContaining({ text: 'these words' }))

    const clipboard = stubCopyCommand()
    selectWords(surface2)
    fireEvent.click(
      within(await screen.findByRole('toolbar', { name: 'Selection toolbar' })).getByRole('button', { name: 'Copy' }),
    )
    expect(clipboard.getData('text/plain')).toBe('these words')
    expect(clipboard.getData('text/html')).toBe('these words')
    view2.unmount()
  })

  it('shows Copy failed when the browser declines the copy command', async () => {
    document.execCommand = () => false
    const { props: noteProps } = props()
    render(<NoteContentPanel {...noteProps} />)
    selectWords(await screen.findByTestId('readonly-markdown'))
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Copy failed')
  })

  it('writes plain text for a selection in an HTML note', async () => {
    const { props: noteProps } = props()
    const note = { ...noteProps.selectedNote, noteType: 'html' as const, fileName: 'note.html', id: 'note-1-note.html' }
    render(<NoteContentPanel {...noteProps} selectedNote={note} selectedNoteId={note.id} noteContentData={null} />)
    const iframe = screen.getByTitle('Note Preview') as HTMLIFrameElement
    const doc = iframe.contentDocument!
    doc.open()
    doc.write('<p>Select <strong>these words</strong></p>')
    doc.close()
    fireEvent.load(iframe)
    const range = doc.createRange()
    range.selectNodeContents(doc.querySelector('strong')!)
    doc.getSelection()!.addRange(range)
    fireEvent.mouseUp(doc.body)
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy' }))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('these words')
  })

  it('hides Ask Vibe and Save as knowledge point when preferences hide them', async () => {
    resetToolbarPreferencesStore('alice')
    window.localStorage.setItem(
      toolbarPreferencesStorageKey('alice'),
      JSON.stringify({
        version: 1,
        top: ['select', 'highlight', 'save-knowledge', 'ask-vibe'],
        floating: ['highlight', 'ask-vibe', 'add-to-chat', 'save-knowledge', 'copy'],
        hidden: ['ask-vibe', 'save-knowledge'],
      }),
    )
    try {
      const { props: noteProps } = props()
      renderSlotTree((slotProps) => (
        <NoteContentPanel
          {...noteProps}
          renderSlot={slotProps.renderSlot}
          openPanel={vi.fn()}
          isPanelVisible={() => false}
          setUrlNode={vi.fn()}
          mobilePanel={null}
        />
      ))
      const body = await screen.findByTestId('readonly-markdown')
      selectWords(body.parentElement!.parentElement!)
      const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
      expect(within(toolbar).queryByRole('button', { name: 'Ask Vibe' })).not.toBeInTheDocument()
      expect(within(toolbar).queryByRole('button', { name: 'Save as knowledge point' })).not.toBeInTheDocument()
      expect(within(toolbar).getByRole('button', { name: 'Add to Chat' })).toBeInTheDocument()
      expect(within(toolbar).getByRole('button', { name: 'Copy' })).toBeInTheDocument()
    } finally {
      window.localStorage.clear()
    }
  })

  it('keeps the active Highlight tool across a body reload and resets when preferences remove it', async () => {
    vi.stubGlobal('CSS', { highlights: new Map() })
    vi.stubGlobal('Highlight', class {})
    const host = document.createElement('div')
    document.body.appendChild(host)
    try {
      const { props: noteProps } = props({ isNoteEditEnabled: true, toolbarHost: host })
      const panel = (value: Record<string, unknown>, slotProps: SlotPropsBundle) => (
        <NoteContentPanel
          {...value}
          renderSlot={slotProps.renderSlot}
          openPanel={vi.fn()}
          isPanelVisible={() => false}
          setUrlNode={vi.fn()}
          mobilePanel={null}
        />
      )
      const view = renderSlotTree((slotProps) => panel(noteProps, slotProps))
      const tools = await waitFor(() => within(host).getByRole('toolbar', { name: 'Note tools' }))
      expect(within(tools).queryByRole('button', { name: 'Translate' })).not.toBeInTheDocument()
      fireEvent.click(within(tools).getByRole('button', { name: 'Highlight' }))
      expect(within(tools).getByRole('button', { name: 'Highlight' })).toHaveAttribute('aria-pressed', 'true')

      view.rerender((slotProps) =>
        panel({ ...noteProps, loadingNoteContent: true, noteContentData: null }, slotProps),
      )
      await waitFor(() => expect(within(host).queryByRole('button', { name: 'Highlight' })).not.toBeInTheDocument())

      view.rerender((slotProps) => panel(noteProps, slotProps))
      const restored = await waitFor(() => within(host).getByRole('button', { name: 'Highlight' }))
      expect(restored).toHaveAttribute('aria-pressed', 'true')

      const key = toolbarPreferencesStorageKey('alice')
      const next = { ...DEFAULT_TOOLBAR_PREFERENCES, top: ['select', 'save-knowledge', 'ask-vibe'] }
      const newValue = JSON.stringify(next)
      window.localStorage.setItem(key, newValue)
      act(() => {
        window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
      })
      await waitFor(() =>
        expect(within(host).queryByRole('button', { name: 'Highlight' })).not.toBeInTheDocument(),
      )
      expect(within(host).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
    } finally {
      host.remove()
      vi.unstubAllGlobals()
    }
  })

  it('restores the original image HTML and its description when quoting across a failed image', async () => {
    const { props: noteProps, onAddToChat } = props({
      noteContentData: {
        task_id: 'note-1',
        format: 'markdown',
        content: 'failed-image',
        version: 1,
        updated_at: null,
      },
      imageDescriptions: {
        slides: { page_001: { brief_summary: 'Lecture chart summary' } },
        frames: null,
      },
    })
    renderSlotTree((slotProps) => (
      <NoteContentPanel
        {...noteProps}
        renderSlot={slotProps.renderSlot}
        openPanel={vi.fn()}
        isPanelVisible={() => false}
        setUrlNode={vi.fn()}
        mobilePanel={null}
      />
    ))
    const body = await screen.findByTestId('readonly-markdown')
    const surface = body.parentElement!.parentElement!
    const paragraph = body.querySelector('p')!
    const range = document.createRange()
    range.setStart(paragraph.firstChild as Text, 0)
    range.setEnd(paragraph.lastChild as Text, (paragraph.lastChild as Text).length)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.mouseUp(surface)

    fireEvent.click(
      within(await screen.findByRole('toolbar', { name: 'Selection toolbar' })).getByRole('button', {
        name: 'Add to Chat',
      }),
    )
    expect(onAddToChat).toHaveBeenCalledWith({
      html: 'Before <img src="https://example.org/api/html_notes/task/note-1/file/slides_img/page_001.png" alt="Figure one"> after',
      text: expect.stringContaining('[Image: Lecture chart summary]'),
    })
  })

  it('preserves paragraph, list and table separators when copying a selection across a failed image', async () => {
    const { props: noteProps, onAddToChat } = props({
      noteContentData: {
        task_id: 'note-1',
        format: 'markdown',
        content: 'failed-blocks',
        version: 1,
        updated_at: null,
      },
      imageDescriptions: {
        slides: { page_001: { brief_summary: 'Lecture chart summary' } },
        frames: null,
      },
    })
    renderSlotTree((slotProps) => (
      <NoteContentPanel
        {...noteProps}
        renderSlot={slotProps.renderSlot}
        openPanel={vi.fn()}
        isPanelVisible={() => false}
        setUrlNode={vi.fn()}
        mobilePanel={null}
      />
    ))
    const body = await screen.findByTestId('readonly-markdown')
    const surface = body.parentElement!.parentElement!
    const selectBlocks = () => {
      const range = document.createRange()
      range.setStart(body.querySelector('p')!.firstChild as Text, 0)
      const paragraphs = body.querySelectorAll('p')
      const last = paragraphs[paragraphs.length - 1]
      range.setEnd(last.firstChild as Text, (last.firstChild as Text).length)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      fireEvent.mouseUp(surface)
    }

    selectBlocks()
    fireEvent.click(
      within(await screen.findByRole('toolbar', { name: 'Selection toolbar' })).getByRole('button', {
        name: 'Add to Chat',
      }),
    )
    const context = onAddToChat.mock.calls.at(-1)?.[0] as { html: string; text: string }
    expect(context.html).toContain('<img src="https://example.org/api/html_notes/task/note-1/file/slides_img/page_001.png" alt="Figure one">')
    expect(context.html).not.toContain('Failed to load image')
    expect(context.text).toContain('[Image: Lecture chart summary]')
    expect(context.text.split('\n')).toEqual(
      expect.arrayContaining(['Alpha paragraph one.', 'item one', 'item two', 'Omega paragraph end.']),
    )

    selectBlocks()
    const setData = vi.fn()
    expect(fireEvent.copy(body, { clipboardData: { setData } })).toBe(false)
    expect(setData).toHaveBeenCalledWith('text/html', context.html)
    expect(setData).toHaveBeenCalledWith(
      'text/plain',
      expect.stringContaining('![Figure one](https://example.org/api/html_notes/task/note-1/file/slides_img/page_001.png)'),
    )
    expect(setData).toHaveBeenCalledWith('text/plain', expect.stringContaining('[Image: Lecture chart summary]'))

    const clipboard = stubCopyCommand()
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy' }))
    expect(clipboard.getData('text/html')).toBe(context.html)
    expect(clipboard.getData('text/plain').split('\n')).toEqual(
      expect.arrayContaining([
        'Alpha paragraph one.',
        '- item one',
        '- item two',
        '![Figure one](https://example.org/api/html_notes/task/note-1/file/slides_img/page_001.png)',
        'Omega paragraph end.',
        '[Image: Lecture chart summary]',
      ]),
    )
  })

  it('copies a partial code block verbatim from both the keyboard and the toolbar', async () => {
    const { props: noteProps } = props()
    render(<NoteContentPanel {...noteProps} />)
    const body = await screen.findByTestId('readonly-markdown')
    body.innerHTML = '<pre><code>first\n  echo $HOME\nlast</code></pre>'
    selectWords(body, '  echo $HOME')

    const setData = vi.fn()
    fireEvent.copy(body, { clipboardData: { setData } })
    expect(setData).toHaveBeenCalledWith('text/plain', '  echo $HOME')
    expect(setData).toHaveBeenCalledWith('text/html', '<pre><code>  echo $HOME</code></pre>')

    const clipboard = stubCopyCommand()
    const toolbar = await screen.findByRole('toolbar', { name: 'Selection toolbar' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy' }))
    expect(clipboard.getData('text/plain')).toBe('  echo $HOME')
    expect(clipboard.getData('text/html')).toBe('<pre><code>  echo $HOME</code></pre>')
  })

  it('portals the top tool group into the provided header host and clears the active tool on Escape', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    try {
      const { props: noteProps } = props({ isNoteEditEnabled: true, toolbarHost: host })
      renderSlotTree((slotProps) => (
        <NoteContentPanel
          {...noteProps}
          renderSlot={slotProps.renderSlot}
          openPanel={vi.fn()}
          isPanelVisible={() => false}
          setUrlNode={vi.fn()}
          mobilePanel={null}
        />
      ))
      const tools = await waitFor(() => within(host).getByRole('toolbar', { name: 'Note tools' }))
      const knowledge = within(tools).getByRole('button', { name: 'Knowledge' })
      expect(within(tools).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
      expect(knowledge).toHaveAttribute('aria-pressed', 'false')
      expect(knowledge).not.toHaveAttribute('data-tooltip-shortcut')
      expect(knowledge).not.toHaveAttribute('aria-keyshortcuts')
      fireEvent.keyDown(document.body, { key: 'k' })
      expect(knowledge).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(knowledge)
      expect(knowledge).toHaveAttribute('aria-pressed', 'true')
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(knowledge).toHaveAttribute('aria-pressed', 'false')
    } finally {
      host.remove()
    }
  })
})

const BLOCK_NOTE = [
  'First paragraph.',
  'Second paragraph.',
  '- Alpha item\n- Beta item',
  '![figure](figure.png)',
  'Last paragraph.',
].join('\n\n')

/** Stacks the rendered blocks 40px apart, 20px tall. */
function layOutBlocks(body: HTMLElement): HTMLElement[] {
  const blocks = Array.from(body.querySelectorAll<HTMLElement>(':scope > p, :scope > img, li'))
  blocks.forEach((block, index) => {
    block.getBoundingClientRect = () => new DOMRect(10, index * 40, 300, 20)
  })
  return blocks
}

/**
 * A scroll container at `box` with content to scroll on both axes. Its scrollbars take `barRoom` px of
 * the box on each axis; floating scrollbars take none.
 */
function layOutScroller(element: HTMLElement, box: DOMRect, barRoom = 16, overflow = 100): void {
  element.getBoundingClientRect = () => box
  Object.defineProperties(element, {
    clientWidth: { configurable: true, value: box.width - barRoom },
    clientHeight: { configurable: true, value: box.height - barRoom },
    scrollWidth: { configurable: true, value: box.width - barRoom + overflow },
    scrollHeight: { configurable: true, value: box.height - barRoom + overflow },
  })
  element.style.overflowX = 'auto'
  element.style.overflowY = 'auto'
}

function drag(target: Element, from: [number, number], to: [number, number], finish = true): void {
  fireEvent.pointerDown(target, { button: 0, clientX: from[0], clientY: from[1] })
  fireEvent.mouseDown(target, { button: 0, clientX: from[0], clientY: from[1] })
  fireEvent.pointerMove(document.body, { buttons: 1, clientX: to[0], clientY: to[1] })
  if (!finish) return
  fireEvent.pointerUp(document.body, { button: 0, clientX: to[0], clientY: to[1] })
  fireEvent.click(target, { button: 0, detail: 1, clientX: to[0], clientY: to[1] })
}

describe('NoteContentPanel Vibe Study block selection', () => {
  const ask = vi.fn()
  let dispose: () => void
  let host: HTMLElement

  beforeEach(() => {
    vi.clearAllMocks()
    resetToolbarPreferencesStore('alice')
    window.localStorage.clear()
    matchKnowledgeText.mockResolvedValue({ point_count: 0, matches: [] })
    host = document.createElement('div')
    document.body.appendChild(host)
    dispose = registerVibeSelectionHandler(ask)
  })
  afterEach(() => {
    act(() => dispose())
    host.remove()
    window.getSelection()?.removeAllRanges()
  })

  async function armVibe(overrides: Record<string, unknown> = {}) {
    const { props: noteProps } = props({
      toolbarHost: host,
      noteContentData: { task_id: 'note-1', format: 'markdown', content: BLOCK_NOTE, version: 1, updated_at: null },
      ...overrides,
    })
    const view = render(<NoteContentPanel {...noteProps} />)
    const tools = await waitFor(() => within(host).getByRole('toolbar', { name: 'Note tools' }))
    const vibe = within(tools).getByRole('button', { name: 'Vibe Study' })
    fireEvent.click(vibe)
    const body = screen.getByTestId('readonly-markdown')
    const surface = body.parentElement!.parentElement!
    layOutScroller(surface, new DOMRect(0, 0, 800, 600))
    const blocks = layOutBlocks(body)
    const press = (name: string) => fireEvent.click(within(tools).getByRole('button', { name }))
    const pressed = (name: string) => within(tools).getByRole('button', { name }).getAttribute('aria-pressed')
    const noToolPressed = () =>
      within(tools).getAllByRole('button').every((button) => button.getAttribute('aria-pressed') !== 'true')
    return { ...view, noteProps, surface, body, blocks, tools, press, pressed, noToolPressed }
  }

  const quoted = () => ask.mock.calls.map(([passage]) => passage.text)

  it('quotes the tapped block and keeps the body from handling the click', async () => {
    const { blocks, pressed } = await armVibe()
    drag(blocks[1], [50, 50], [51, 50])

    expect(quoted()).toEqual(['Second paragraph.'])
    expect(ask.mock.calls[0][1]).toBe('note-1')
    expect(blockClick).not.toHaveBeenCalled()
    expect(pressed('Vibe Study')).toBe('true')
  })

  it('quotes everything from the first boxed block to the last, dragged in either direction', async () => {
    const { blocks } = await armVibe()
    drag(blocks[0], [20, 10], [200, 90])
    drag(blocks[2], [200, 90], [20, 10])

    expect(quoted()).toEqual([
      'First paragraph.\nSecond paragraph.\nAlpha item',
      'First paragraph.\nSecond paragraph.\nAlpha item',
    ])
  })

  it('draws the box and outlines the blocks it reaches without marking the note', async () => {
    const { body, blocks } = await armVibe()
    const markup = body.innerHTML
    drag(blocks[0], [20, 10], [200, 50], false)

    expect(screen.getByTestId('note-block-marquee').querySelectorAll('[data-marquee-block]')).toHaveLength(2)
    expect(body.innerHTML).toBe(markup)
    fireEvent.pointerUp(document.body, { button: 0, clientX: 200, clientY: 50 })
    expect(screen.queryByTestId('note-block-marquee')).not.toBeInTheDocument()
  })

  it('does nothing for an empty box, a cancelled pointer, Escape or a note switch', async () => {
    const { blocks, pressed, noteProps, rerender } = await armVibe()
    drag(blocks[0], [20, 25], [200, 35])
    expect(quoted()).toEqual([])

    drag(blocks[0], [20, 10], [200, 50], false)
    fireEvent.pointerCancel(document.body)
    fireEvent.pointerUp(document.body, { button: 0, clientX: 200, clientY: 50 })
    expect(quoted()).toEqual([])

    drag(blocks[0], [20, 10], [200, 50], false)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('note-block-marquee')).not.toBeInTheDocument()
    fireEvent.pointerUp(document.body, { button: 0, clientX: 200, clientY: 50 })
    expect(quoted()).toEqual([])
    expect(pressed('Vibe Study')).toBe('true')

    drag(blocks[0], [20, 10], [200, 50], false)
    rerender(<NoteContentPanel {...noteProps} selectedNote={{ ...noteProps.selectedNote, taskId: 'note-2' }} />)
    fireEvent.pointerUp(document.body, { button: 0, clientX: 200, clientY: 50 })
    expect(quoted()).toEqual([])
  })

  it('leaves a button inside the note to do its own job', async () => {
    const { blocks } = await armVibe()
    const press = vi.fn()
    const button = blocks[1].appendChild(document.createElement('button'))
    button.addEventListener('click', press)
    drag(button, [50, 50], [50, 50])

    expect(press).toHaveBeenCalled()
    expect(quoted()).toEqual([])
  })

  it('lets an outside press on the body reach open menus', async () => {
    const { blocks } = await armVibe()
    const outsidePress = vi.fn()
    document.addEventListener('mousedown', outsidePress)
    drag(blocks[1], [50, 50], [50, 50])
    document.removeEventListener('mousedown', outsidePress)

    expect(outsidePress).toHaveBeenCalled()
    expect(blockClick).not.toHaveBeenCalled()
  })

  it('says so when the boxed content has no text', async () => {
    const { blocks } = await armVibe()
    drag(blocks[4], [50, 170], [50, 170])

    expect(await screen.findByRole('alert')).toHaveTextContent('The boxed content has no text to quote')
    expect(quoted()).toEqual([])
  })

  it('quotes a touch tap once its click has landed, so the sheet it opens never receives that click', async () => {
    const { blocks } = await armVibe()
    const at = { button: 0, clientX: 50, clientY: 50 }
    fireEvent.pointerDown(blocks[1], { ...at, pointerType: 'touch' })
    fireEvent.pointerUp(blocks[1], { ...at, pointerType: 'touch' })
    expect(quoted()).toEqual([])

    fireEvent.click(blocks[1], { ...at, detail: 1 })
    expect(quoted()).toEqual(['Second paragraph.'])
  })

  it('leaves a press on a scrollbar to scroll, keeping the draft', async () => {
    const { surface, blocks } = await armVibe()
    // The note's own horizontal and vertical scrollbars.
    drag(surface, [50, 590], [130, 590])
    drag(surface, [790, 50], [790, 130])
    // A wide block's horizontal scrollbar.
    layOutScroller(blocks[1], new DOMRect(10, 40, 300, 36))
    drag(blocks[1], [50, 70], [130, 70])
    // The sticky scrollbar of a wide table.
    const bar = blocks[0].appendChild(document.createElement('div'))
    bar.className = 'mineru-table-scrollbar'
    drag(bar.appendChild(document.createElement('div')), [50, 10], [130, 10])

    expect(quoted()).toEqual([])
    expect(screen.queryByTestId('note-block-marquee')).not.toBeInTheDocument()
  })

  it('leaves a press on a floating scrollbar to scroll, keeping the draft', async () => {
    const { surface, blocks } = await armVibe()
    // The note's own horizontal and vertical scrollbars, floating over the blocks beneath them.
    layOutScroller(surface, new DOMRect(0, 0, 300, 50), 0)
    drag(surface, [50, 45], [130, 45])
    drag(surface, [290, 10], [290, 90])
    // A wide block's horizontal scrollbar.
    layOutScroller(blocks[1], new DOMRect(10, 40, 300, 36), 0)
    drag(blocks[1], [50, 70], [130, 45])

    expect(quoted()).toEqual([])
    expect(screen.queryByTestId('note-block-marquee')).not.toBeInTheDocument()
  })

  it('quotes a press near the edge of a container with nothing to scroll', async () => {
    const { blocks } = await armVibe()
    layOutScroller(blocks[1], new DOMRect(10, 40, 300, 20), 0, 0)
    drag(blocks[1], [305, 55], [305, 55])

    expect(quoted()).toEqual(['Second paragraph.'])
  })

  it('lets the reader close the failure notice and keep the tool', async () => {
    const { blocks, pressed } = await armVibe()
    drag(blocks[4], [50, 170], [50, 170])
    await screen.findByRole('alert')

    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(pressed('Vibe Study')).toBe('true')
  })

  it('holds the box to the visible note when the pointer leaves it', async () => {
    const { surface, blocks } = await armVibe()
    // The first two blocks are scrolled out above the note.
    layOutScroller(surface, new DOMRect(0, 70, 800, 600))
    drag(blocks[3], [50, 130], [50, 5])

    expect(quoted()).toEqual(['Alpha item\nBeta item'])
  })

  it('drops the failure notice when the tool returns to the plain selection state', async () => {
    const { blocks, press } = await armVibe()
    drag(blocks[4], [50, 170], [50, 170])
    expect(await screen.findByRole('alert')).toHaveTextContent('The boxed content has no text to quote')

    press('Vibe Study')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('returns to the plain selection state when the Vibe Study plugin goes away', async () => {
    const { noToolPressed } = await armVibe()
    act(() => dispose())

    await waitFor(() => expect(noToolPressed()).toBe(true))
    expect(within(host).queryByRole('button', { name: 'Vibe Study' })).not.toBeInTheDocument()
  })

  it('leaves Vibe Study out of the header tools and shortcuts of an HTML note', async () => {
    const { props: noteProps } = props({ toolbarHost: host })
    render(
      <NoteContentPanel
        {...noteProps}
        selectedNote={{ ...noteProps.selectedNote, noteType: 'html', fileName: 'note.html' }}
      />,
    )
    const tools = await waitFor(() => within(host).getByRole('toolbar', { name: 'Note tools' }))

    expect(within(tools).queryByRole('button', { name: 'Vibe Study' })).not.toBeInTheDocument()
    expect(within(tools).queryByRole('button', { name: 'Select' })).not.toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 's' })
    expect(
      within(tools).queryAllByRole('button').filter((button) => button.getAttribute('aria-pressed') === 'true'),
    ).toHaveLength(0)
  })
})
