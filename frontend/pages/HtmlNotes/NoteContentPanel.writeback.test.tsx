import { createRef } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/core'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import { NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel } from './NoteContentPanel'

vi.mock('@panzoom/panzoom', () => ({ default: vi.fn(() => ({ destroy: vi.fn(), zoomWithWheel: vi.fn() })) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: {
      listNoteHighlights: vi.fn(async () => ({ highlights: [] })),
    },
  }
})
vi.mock('../../components/AuthImage', () => ({
  AuthImage: ({ onAuthError: _onAuthError, ...props }: Record<string, unknown>) => <img {...props} />,
}))
vi.mock('./GeneratingNotePanel', () => ({ GeneratingNotePanel: () => null }))

const NOTE = [
  '# Lecture',
  '',
  'First paragraph.',
  '',
  'Second paragraph about entropy. <span data-citation="" data-hash="abcd1234" data-page="3" data-label="p.3"></span>',
  '',
  'Last paragraph.',
].join('\n')

const SAVED = { ok: true, json: async () => ({ version: 8, saved_at: new Date().toISOString() }) }

function renderNote(content = NOTE) {
  const editorRef = createRef<TiptapEditorRef>()
  const utils = render(
    <NoteContentPanel
      selectedNote={{
        id: 'task-1-note.md',
        title: 'Test',
        htmlContent: '',
        createdAt: new Date(),
        hasRecording: false,
        hasSlides: false,
        hasSubtitle: false,
        taskId: 'task-1',
        fileName: 'note.md',
        noteType: 'markdown',
      }}
      selectedNoteId="task-1-note.md"
      selectedGeneratingNote={undefined}
      selectedGeneratingNoteId={null}
      noteContentData={{ task_id: 'task-1', format: 'markdown', content, version: 7, updated_at: null }}
      loadingNoteContent={false}
      noteContentError={null}
      isNoteEditEnabled
      imageDescriptions={{ slides: null, frames: null }}
      retrySelection={null}
      defaultModel=""
      provider="openai"
      iframeRef={{ current: null }}
      tiptapEditorRef={editorRef}
      onRetryModelSelect={vi.fn()}
      onRetryStage={vi.fn()}
      onFailedImagesUpdate={vi.fn()}
      onSkipFailedAndGenerate={vi.fn()}
      onEditorTextSelect={vi.fn()}
      onNoteContentDataChange={vi.fn()}
      onClearMarkdownCache={vi.fn()}
      onAddToChat={vi.fn()}
      onRetryLoadNoteContent={vi.fn()}
      pdfEntries={[]}
      mineruBlocks={[]}
      onMineruBlockHover={vi.fn()}
      onMineruBlockClick={vi.fn()}
    />,
    { wrapper: NotificationProvider },
  )
  return { ...utils, editorRef }
}

function proseEditor(container: HTMLElement): Editor {
  return (container.querySelector('.tiptap') as unknown as { editor: Editor }).editor
}

function selectText(editor: Editor, text: string): void {
  selectTextNth(editor, text, 0)
}

function selectTextNth(editor: Editor, text: string, occurrence: number): void {
  let seen = 0
  let from = -1
  editor.state.doc.descendants((node, pos) => {
    if (from < 0 && node.isText && node.text?.includes(text)) {
      if (seen === occurrence) from = pos + (node.text?.indexOf(text) ?? 0)
      seen += 1
    }
    return from < 0
  })
  expect(from).toBeGreaterThan(-1)
  editor.commands.setTextSelection({ from, to: from + text.length })
}

const DUPLICATE_NOTE = ['# Lecture', '', 'Same.', '', 'Middle.', '', 'Same.', '', 'Last paragraph.'].join('\n')

function savedMarkdown(call = 0): { content: string; version: number } {
  return JSON.parse(vi.mocked(fetch).mock.calls[call][1]?.body as string)
}

const CHAT_ANSWER =
  'Entropy counts microstates. <span data-citation="" data-hash="abcd1234" data-page="5" data-label="p.5"></span>'

describe('Chat write-back into the note editor', () => {
  beforeEach(() => {
    // jsdom lays nothing out; ProseMirror and the bubble menu measure the selection with these.
    const emptyRects = { length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }
    Range.prototype.getClientRects = () => emptyRects as unknown as DOMRectList
    Range.prototype.getBoundingClientRect = () => new DOMRect()
    vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(SAVED))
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
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('inserts below the selected paragraph and saves through the versioned note PUT with the source marker and citation', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    selectText(proseEditor(container), 'First')
    let result
    await act(async () => {
      result = await editorRef.current?.insertBelowSelection(CHAT_ANSWER, 'From Chat')
    })
    expect(result).toEqual({ status: 'saved' })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = vi.mocked(fetch).mock.calls[0]
    expect(url).toBe('/api/html_notes/task/task-1/note')
    expect(init?.method).toBe('PUT')
    const payload = savedMarkdown()
    expect(payload.version).toBe(7)
    expect(payload.source).toBe('replace')
    expect(payload.content).toContain(
      'First paragraph.\n\n<details data-chat-insert open>\n<summary>From Chat</summary>\n\nEntropy counts microstates.',
    )
    expect(payload.content).toContain('<span data-citation="" data-hash="abcd1234" data-page="5" data-label="p.5"></span>')
    expect(payload.content.indexOf('</details>')).toBeLessThan(payload.content.indexOf('Second paragraph'))
    expect(container.querySelector('details[data-chat-insert] .citation-pill')).toHaveAttribute(
      'data-citation-page',
      '5',
    )
  })

  it('survives save and reload: the saved markdown renders the same block and citation pill', async () => {
    const first = renderNote()
    await waitFor(() => expect(first.editorRef.current).toBeTruthy())
    selectText(proseEditor(first.container), 'First')
    await act(async () => {
      await first.editorRef.current?.insertBelowSelection(CHAT_ANSWER, 'From Chat')
    })
    const stored = savedMarkdown().content
    first.unmount()

    const reloaded = renderNote(stored)
    await waitFor(() => expect(reloaded.container.querySelector('details[data-chat-insert]')).toBeInTheDocument())
    expect(reloaded.container.querySelector('details[data-chat-insert] > summary')?.textContent).toBe('From Chat')
    expect(reloaded.container.querySelector('details[data-chat-insert] .citation-pill')).toBeInTheDocument()
  })

  it('inserts below the reading-position citation when nothing is selected', async () => {
    const { editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    await act(async () => {
      await editorRef.current?.insertBelowSelection('Reading note.', 'From Chat', { page: 3, hash: 'abcd1234' })
    })
    const { content } = savedMarkdown()
    expect(content.indexOf('Second paragraph')).toBeLessThan(content.indexOf('Reading note.'))
    expect(content.indexOf('Reading note.')).toBeLessThan(content.indexOf('Last paragraph.'))
  })

  it('appends at the end of the note when nothing is selected and no reading position matches', async () => {
    const { editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    await act(async () => {
      await editorRef.current?.insertBelowSelection('Tail note.', 'From Chat')
    })
    const { content } = savedMarkdown()
    expect(content.indexOf('Last paragraph.')).toBeLessThan(content.indexOf('Tail note.'))
  })

  it('reports a version conflict, keeps the editor banner and refuses further edits until it is resolved', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 409,
      headers: new Headers({ 'X-Server-Version': '12' }),
      json: async () => ({ detail: 'Version conflict' }),
    } as Response)
    selectText(proseEditor(container), 'First')
    let first
    await act(async () => {
      first = await editorRef.current?.insertBelowSelection(CHAT_ANSWER, 'From Chat')
    })
    expect(first).toEqual({ status: 'conflict' })
    expect(screen.getByText('This note changed in another place')).toBeInTheDocument()

    const htmlBefore = editorRef.current?.getHTML()
    let second
    await act(async () => {
      second = await editorRef.current?.insertBelowSelection('Another.', 'From Chat')
    })
    expect(second).toEqual({ status: 'conflict' })
    expect(editorRef.current?.getHTML()).toBe(htmlBefore)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('reports a failed save as an error while the edit stays in the body', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('network down'))
    selectText(proseEditor(container), 'First')
    let result
    await act(async () => {
      result = await editorRef.current?.insertBelowSelection('Kept locally.', 'From Chat')
    })
    expect(result).toEqual({ status: 'error' })
    expect(editorRef.current?.getText()).toContain('Kept locally.')
  })

  it('replaces the selected paragraph only, saving through the same PUT', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    selectText(proseEditor(container), 'First')
    const paragraph = editorRef.current?.selectedParagraph()
    expect(paragraph?.markdown).toBe('First paragraph.')
    expect(typeof paragraph?.target).toBe('string')
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph(
        paragraph?.markdown ?? '',
        'A sharper first paragraph.',
        paragraph?.target,
      )
    })
    expect(result).toEqual({ status: 'saved' })
    const payload = savedMarkdown()
    expect(payload.version).toBe(7)
    expect(payload.source).toBe('replace')
    expect(payload.content).toContain('A sharper first paragraph.')
    expect(payload.content).not.toContain('First paragraph.')
    expect(payload.content).toContain('Second paragraph about entropy.')
    expect(payload.content).toContain('Last paragraph.')
  })

  it('replaces the selected paragraph when no target is supplied and the selection is inside it', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    selectText(proseEditor(container), 'First')
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('First paragraph.', 'Selected rewrite.')
    })
    expect(result).toEqual({ status: 'saved' })
    expect(savedMarkdown().content).toContain('Selected rewrite.')
  })

  it('leaves the body unchanged and does not save when the paragraph changed since the suggestion', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    selectText(proseEditor(container), 'First')
    const target = editorRef.current?.selectedParagraph()?.target
    const before = editorRef.current?.getHTML()
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('First paragraph, before it was edited.', 'Rewritten.', target)
    })
    expect(result).toEqual({ status: 'changed' })
    expect(editorRef.current?.getHTML()).toBe(before)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reports changed and leaves the identical twin untouched when the registered paragraph was edited', async () => {
    const { container, editorRef } = renderNote(DUPLICATE_NOTE)
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    selectTextNth(editor, 'Same.', 0)
    const target = editorRef.current?.selectedParagraph()?.target
    editor.commands.insertContent('Edited.')
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('Same.', 'Rewritten.', target)
    })
    expect(result).toEqual({ status: 'changed' })
    expect(editorRef.current?.getText().match(/Same\./g)).toHaveLength(1)
    expect(editorRef.current?.getText()).toContain('Edited.')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('replaces only the registered paragraph when both duplicates are unchanged and the cursor moved to the twin', async () => {
    const { container, editorRef } = renderNote(DUPLICATE_NOTE)
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    selectTextNth(editor, 'Same.', 0)
    const target = editorRef.current?.selectedParagraph()?.target
    selectTextNth(editor, 'Same.', 1)
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('Same.', 'First rewritten.', target)
    })
    expect(result).toEqual({ status: 'saved' })
    expect(savedMarkdown().content).toContain('First rewritten.\n\nMiddle.\n\nSame.')
  })

  it('keeps repeated selections as independent targets across edits', async () => {
    const { container, editorRef } = renderNote(DUPLICATE_NOTE)
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    selectTextNth(editor, 'Same.', 0)
    const first = editorRef.current?.selectedParagraph()
    selectTextNth(editor, 'Same.', 1)
    const second = editorRef.current?.selectedParagraph()
    expect(first?.target).toBeTruthy()
    expect(second?.target).toBeTruthy()
    expect(first?.target).not.toBe(second?.target)
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('Same.', 'A much longer first rewrite.', first?.target)
    })
    expect(result).toEqual({ status: 'saved' })
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('Same.', 'Second rewritten.', second?.target)
    })
    expect(result).toEqual({ status: 'saved' })
    expect(savedMarkdown(1).content).toContain('A much longer first rewrite.\n\nMiddle.\n\nSecond rewritten.')
  })

  it('follows the registered paragraph after a new paragraph is inserted above it', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    const editor = proseEditor(container)
    selectText(editor, 'First')
    const target = editorRef.current?.selectedParagraph()?.target
    editor.commands.insertContentAt(0, '<p>Inserted first.</p>')
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('First paragraph.', 'Rewritten.', target)
    })
    expect(result).toEqual({ status: 'saved' })
    const { content } = savedMarkdown()
    expect(content).toContain('Inserted first.')
    expect(content).toContain('Rewritten.')
    expect(content).not.toContain('First paragraph.')
    expect(content.indexOf('Inserted first.')).toBeLessThan(content.indexOf('Rewritten.'))
    expect(content.indexOf('Rewritten.')).toBeLessThan(content.indexOf('Second paragraph'))
  })

  it('reports unlocated when no target is supplied and the selection is outside the paragraph', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    selectText(proseEditor(container), 'Second')
    const before = editorRef.current?.getHTML()
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('First paragraph.', 'Rewritten.')
    })
    expect(result).toEqual({ status: 'unlocated' })
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('First paragraph.', 'Rewritten.', 'unknown-target')
    })
    expect(result).toEqual({ status: 'unlocated' })
    expect(editorRef.current?.getHTML()).toBe(before)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('replaces the selected paragraph when the target is unknown and the selection is inside it', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    selectText(proseEditor(container), 'First')
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('First paragraph.', 'Fallback rewrite.', 'unknown-target')
    })
    expect(result).toEqual({ status: 'saved' })
    expect(savedMarkdown().content).toContain('Fallback rewrite.')
  })

  it('forgets targets when the editor is remounted', async () => {
    const first = renderNote(DUPLICATE_NOTE)
    await waitFor(() => expect(first.editorRef.current).toBeTruthy())
    selectTextNth(proseEditor(first.container), 'Same.', 0)
    const oldTarget = first.editorRef.current?.selectedParagraph()?.target
    first.unmount()

    const second = renderNote(DUPLICATE_NOTE)
    await waitFor(() => expect(second.editorRef.current).toBeTruthy())
    selectTextNth(proseEditor(second.container), 'Middle', 0)
    let result
    await act(async () => {
      result = await second.editorRef.current?.replaceParagraph('Same.', 'Rewritten.', oldTarget)
    })
    expect(result).toEqual({ status: 'unlocated' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reports a conflict for an accepted edit that meets a newer server version', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 409,
      headers: new Headers({ 'X-Server-Version': '9' }),
      json: async () => ({ detail: 'Version conflict' }),
    } as Response)
    selectText(proseEditor(container), 'First')
    const target = editorRef.current?.selectedParagraph()?.target
    let result
    await act(async () => {
      result = await editorRef.current?.replaceParagraph('First paragraph.', 'Rewritten.', target)
    })
    expect(result).toEqual({ status: 'conflict' })
    expect(screen.getByText('This note changed in another place')).toBeInTheDocument()
  })

  it('strips scripts, event handlers and iframes from chat markup before it reaches the body or the save', async () => {
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    selectText(proseEditor(container), 'First')
    await act(async () => {
      await editorRef.current?.insertBelowSelection(
        'Hello <img src="x" onerror="window.__pwned=1"><script>window.__pwned=2</script><iframe src="https://evil.test"></iframe>',
        'From Chat',
      )
    })
    const { content } = savedMarkdown()
    expect(content).not.toMatch(/<script|onerror|<iframe/i)
    expect(container.querySelector('script, iframe, [onerror]')).toBeNull()
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined()
  })
})
