import { setTestLanguage, testChineseErrors, testLocale } from '@/test/localeI18n'
import { createRef, type ComponentProps } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import type { ChapterRegenerateMessage } from '../../services/api'

const regenerateChapterStream = vi.fn()

vi.mock('@panzoom/panzoom', () => ({ default: vi.fn(() => ({ destroy: vi.fn(), zoomWithWheel: vi.fn() })) }))
vi.mock('react-i18next', () => import('@/test/localeI18n'))
vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: {
      regenerateChapterStream: (...args: unknown[]) => regenerateChapterStream(...args),
      listNoteHighlights: vi.fn(async () => ({ highlights: [] })),
    },
  }
})
vi.mock('../../components/AuthImage', () => ({
  AuthImage: ({ onAuthError: _onAuthError, ...props }: Record<string, unknown>) => <img {...props} />,
}))
vi.mock('./GeneratingNotePanel', () => ({ GeneratingNotePanel: () => null }))

import { NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel } from './NoteContentPanel'

const NOTE = '# Lecture\n\n## Intro\n\nold intro\n\n## Graphs\n\nold graphs'

function renderNote({ chaptered = true, content = NOTE }: { chaptered?: boolean; content?: string } = {}) {
  const editorRef = createRef<TiptapEditorRef>()
  const props = {
    selectedNote: {
      id: 'task-1-note.md',
      title: 'Test',
      htmlContent: '',
      createdAt: new Date(),
      hasRecording: false,
      hasSlides: false,
      hasSubtitle: false,
      taskId: 'task-1',
      fileName: 'note.md',
      noteType: 'markdown' as const,
    },
    selectedNoteId: 'task-1-note.md',
    selectedGeneratingNote: undefined,
    selectedGeneratingNoteId: null,
    noteContentData: { task_id: 'task-1', format: 'markdown', content, version: 3, updated_at: null, chaptered },
    loadingNoteContent: false,
    noteContentError: null,
    isNoteEditEnabled: true,
    imageDescriptions: { slides: null, frames: null },
    retrySelection: null,
    defaultModel: '',
    provider: 'openai',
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
  } satisfies ComponentProps<typeof NoteContentPanel>
  return { ...render(<NoteContentPanel {...props} />, { wrapper: NotificationProvider }), editorRef }
}

/** A stream the test drives: `send` delivers messages, `finish`/`fail` settle the request. */
function controlledStream() {
  let onMessage: (msg: ChapterRegenerateMessage) => void = () => undefined
  let signal: AbortSignal | undefined
  let settle: { resolve: () => void; reject: (error: Error) => void } = { resolve: () => {}, reject: () => {} }
  regenerateChapterStream.mockImplementation(
    (_task: string, _request: unknown, handler: typeof onMessage, abort?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        onMessage = handler
        signal = abort
        settle = { resolve, reject }
      }),
  )
  return {
    send: (msg: ChapterRegenerateMessage) => act(() => onMessage(msg)),
    finish: () => act(async () => settle.resolve()),
    fail: (message: string) => act(async () => settle.reject(new Error(message))),
    signal: () => signal,
  }
}

/** A PUT the test settles itself: `succeed` answers 200 with the next version, `reject` answers 500. */
function controlledPut() {
  let settle: (response: Response) => void = () => undefined
  vi.mocked(fetch).mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        settle = resolve
      }),
  )
  return {
    succeed: (version = 4) =>
      act(async () => {
        settle({ ok: true, json: async () => ({ version, saved_at: new Date().toISOString() }) } as Response)
      }),
    reject: () =>
      act(async () => {
        settle({
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          text: async () => JSON.stringify({ detail: 'Save failed' }),
        } as Response)
      }),
  }
}

/** Editor HTML without the table-of-contents heading ids, which the extension assigns after load. */
const noteHtml = (editorRef: { current: TiptapEditorRef | null }) =>
  editorRef.current!.getHTML().replace(/ (?:id|data-toc-id)="[^"]*"/g, '')

function headingButton(container: HTMLElement, title: string): HTMLButtonElement | null {
  const heading = [...container.querySelectorAll('h2')].find((h) => h.textContent?.trim() === title)
  return heading?.querySelector<HTMLButtonElement>('.chapter-regenerate-button') ?? null
}

async function startRegeneration(container: HTMLElement, title: string) {
  await waitFor(() => expect(headingButton(container, title)).toBeTruthy())
  fireEvent.click(headingButton(container, title)!)
}

function appendInChapter(editorRef: { current: TiptapEditorRef | null }, needle: string, addition: string) {
  const editor = editorRef.current!.getEditor()!
  let at = -1
  editor.state.doc.descendants((node, pos) => {
    if (at >= 0) return false
    if (node.isText && node.text?.includes(needle)) at = pos + node.text.indexOf(needle) + needle.length
    return at < 0
  })
  if (at < 0) throw new Error(`Text not found: ${needle}`)
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText(addition, at, at))
  })
}

function deleteHeading(editorRef: { current: TiptapEditorRef | null }, title: string) {
  const editor = editorRef.current!.getEditor()!
  let pos = -1
  editor.state.doc.forEach((node, offset) => {
    if (node.type.name === 'heading' && node.textContent.trim() === title) pos = offset
  })
  if (pos < 0) throw new Error(`Heading not found: ${title}`)
  act(() => {
    editor.commands.deleteRange({ from: pos, to: pos + editor.state.doc.nodeAt(pos)!.nodeSize })
  })
}

describe('Per-chapter regeneration in the note editor', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ version: 4, saved_at: new Date().toISOString() }) }),
    )
    regenerateChapterStream.mockReset()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('offers a subtle regenerate button on chapter headings (H2) only', async () => {
    const { container } = renderNote()
    await waitFor(() => expect(container.querySelectorAll('.chapter-regenerate-button')).toHaveLength(2))
    for (const button of container.querySelectorAll('.chapter-regenerate-button')) {
      expect(button.closest('h1, h2, h3')?.tagName).toBe('H2')
      expect(button).toHaveAccessibleName('Regenerate chapter')
    }
    expect(container.querySelector('h1 .chapter-regenerate-button')).toBeNull()
  })

  it('tags its controls with the interface language inside a Japanese note', async () => {
    const stream = controlledStream()
    const { container } = renderNote({ content: '# 講義\n\n## はじめに\n\nこれは古い説明です。' })
    await startRegeneration(container, 'はじめに')
    stream.send({ type: 'chapter_text', chapter_id: 1, text: '## はじめに\n\nこれは新しい説明です。', chars: 18 })

    const nearest = (element: Element) => element.closest('[lang]')?.getAttribute('lang')
    const card = screen.getByRole('region', { name: 'はじめに' })
    expect(nearest(screen.getByRole('button', { name: 'Cancel' }))).toBe('en')
    expect(nearest(within(card).getByText('これは新しい説明です。'))).toBe('ja')
    expect(nearest(within(card).getByRole('heading', { name: 'はじめに' }))).toBe('ja')
  })

  it('hides the regenerate button on notes written by the single writer', async () => {
    const { container } = renderNote({ chaptered: false })
    await waitFor(() => expect(container.querySelector('h2')).not.toBeNull())
    expect(container.querySelector('.chapter-regenerate-button')).toBeNull()
  })

  it('streams the chapter into a live card, then replaces only that section and saves it', async () => {
    const stream = controlledStream()
    const { container, editorRef } = renderNote()
    await startRegeneration(container, 'Graphs')

    expect(regenerateChapterStream).toHaveBeenCalledWith(
      'task-1',
      { chapterTitle: 'Graphs', chapterIndex: 2, headings: ['Intro', 'Graphs'] },
      expect.any(Function),
      expect.any(AbortSignal),
    )
    stream.send({ type: 'start', chapter_id: 2, title: 'Graphs', max_chars: 900 })
    stream.send({ type: 'chapter_text', chapter_id: 2, text: '## Graphs\n\nnew dra', chars: 18 })
    const card = screen.getByRole('region', { name: 'Graphs' })
    expect(card).toHaveTextContent('new dra')
    expect(card.querySelector('.chapter-stream-caret')).toBeTruthy()
    expect(headingButton(container, 'Graphs')).toBeNull() // one regeneration per chapter at a time
    expect(headingButton(container, 'Intro')).toBeTruthy()

    stream.send({ type: 'chapter_done', chapter_id: 2, status: 'done', chars: 30, rewrite_rounds: 0 })
    stream.send({ type: 'done', chapter_id: 2, title: 'Graphs', markdown: '## Graphs\n\nnew graphs with $x^2$\n' })
    await stream.finish()

    await waitFor(() => expect(screen.queryByRole('region', { name: 'Graphs' })).toBeNull())
    const html = editorRef.current!.getHTML()
    expect(html).toContain('new graphs with')
    expect(html).not.toContain('old graphs')
    expect(html).toContain('old intro')

    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    const payload = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(payload.content).toContain('## Graphs\n\nnew graphs with $x^2$')
    expect(payload.content).toContain('## Intro\n\nold intro')
  })

  it('saves unsaved edits before requesting a chapter rewrite', async () => {
    const stream = controlledStream()
    const put = controlledPut()
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(headingButton(container, 'Graphs')).toBeTruthy())
    appendInChapter(editorRef, 'old graphs', ' my note')

    fireEvent.click(headingButton(container, 'Graphs')!)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    const payload = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(payload.content).toContain('old graphs my note')
    expect(regenerateChapterStream).not.toHaveBeenCalled()

    await put.succeed()
    await waitFor(() =>
      expect(regenerateChapterStream).toHaveBeenCalledWith(
        'task-1',
        { chapterTitle: 'Graphs', chapterIndex: 2, headings: ['Intro', 'Graphs'] },
        expect.any(Function),
        expect.any(AbortSignal),
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await stream.fail('The operation was aborted.')
  })

  it('shows a save failure and sends no request when unsaved edits cannot be saved', async () => {
    controlledStream()
    const put = controlledPut()
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(headingButton(container, 'Graphs')).toBeTruthy())
    appendInChapter(editorRef, 'old graphs', ' my note')
    const edited = noteHtml(editorRef)

    fireEvent.click(headingButton(container, 'Graphs')!)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    await put.reject()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not save the open note. Save it, then try again.',
    )
    expect(regenerateChapterStream).not.toHaveBeenCalled()
    expect(noteHtml(editorRef)).toBe(edited)
    expect(edited).toContain('old graphs my note')
  })

  it('requests the rewrite without saving when the note has no unsaved edits', async () => {
    const stream = controlledStream()
    const { container } = renderNote()
    await waitFor(() => expect(headingButton(container, 'Graphs')).toBeTruthy())

    fireEvent.click(headingButton(container, 'Graphs')!)
    expect(regenerateChapterStream).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await stream.fail('The operation was aborted.')
  })

  it('sends no request when the rewrite is cancelled while the note is saving', async () => {
    controlledStream()
    const put = controlledPut()
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(headingButton(container, 'Graphs')).toBeTruthy())
    appendInChapter(editorRef, 'old graphs', ' my note')

    fireEvent.click(headingButton(container, 'Graphs')!)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeVisible())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await put.succeed()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(regenerateChapterStream).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Graphs' })).toBeNull()
  })

  it('reports a heading removed while the note was saving without requesting', async () => {
    controlledStream()
    const put = controlledPut()
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(headingButton(container, 'Graphs')).toBeTruthy())
    appendInChapter(editorRef, 'old graphs', ' my note')

    fireEvent.click(headingButton(container, 'Graphs')!)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    deleteHeading(editorRef, 'Graphs')
    await put.succeed()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The chapter heading was removed, so nothing was replaced.',
    )
    expect(regenerateChapterStream).not.toHaveBeenCalled()
  })

  it('treats an edit made while saving as a change during the rewrite', async () => {
    const stream = controlledStream()
    const put = controlledPut()
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(headingButton(container, 'Graphs')).toBeTruthy())
    appendInChapter(editorRef, 'old graphs', ' my note')

    fireEvent.click(headingButton(container, 'Graphs')!)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    appendInChapter(editorRef, 'my note', ' during save')
    await put.succeed()
    await waitFor(() => expect(regenerateChapterStream).toHaveBeenCalled())

    stream.send({ type: 'done', chapter_id: 2, title: 'Graphs', markdown: '## Graphs\n\nnew graphs\n' })
    await stream.finish()

    expect(await screen.findByText(/You edited this chapter/)).toBeVisible()
    expect(noteHtml(editorRef)).toContain('old graphs my note during save')
    expect(noteHtml(editorRef)).not.toContain('new graphs')
  })

  it('keeps an edited chapter during a rewrite and replaces it only after confirmation', async () => {
    const stream = controlledStream()
    const { container, editorRef } = renderNote()
    await startRegeneration(container, 'Graphs')
    appendInChapter(editorRef, 'old graphs', ' my note')
    stream.send({ type: 'chapter_text', chapter_id: 2, text: '## Graphs\n\nnew dra', chars: 20 })
    stream.send({ type: 'done', chapter_id: 2, title: 'Graphs', markdown: '## Graphs\n\nnew graphs\n' })
    await stream.finish()

    const card = await screen.findByRole('region', { name: 'Graphs' })
    expect(card).toHaveTextContent('new graphs')
    expect(noteHtml(editorRef)).toContain('old graphs my note')
    expect(noteHtml(editorRef)).not.toContain('new graphs')
    expect(screen.getByText(/You edited this chapter/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Replace my text' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Replace my text' }))
    await waitFor(() => expect(noteHtml(editorRef)).toContain('new graphs'))
    expect(noteHtml(editorRef)).not.toContain('my note')
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    const payload = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(payload.source).toBe('generate')
    expect(payload.before_replace_content).toContain('old graphs my note')
    expect(payload.content).toContain('new graphs')
    expect(payload.content).not.toContain('my note')
  })

  it('replaces the chapter when another chapter was edited meanwhile', async () => {
    const stream = controlledStream()
    const { container, editorRef } = renderNote()
    await startRegeneration(container, 'Graphs')
    appendInChapter(editorRef, 'old intro', ' extra')
    stream.send({ type: 'done', chapter_id: 2, title: 'Graphs', markdown: '## Graphs\n\nnew graphs\n' })
    await stream.finish()

    await waitFor(() => expect(screen.queryByRole('region', { name: 'Graphs' })).toBeNull())
    expect(noteHtml(editorRef)).toContain('new graphs')
    expect(noteHtml(editorRef)).toContain('old intro extra')
    expect(noteHtml(editorRef)).not.toContain('old graphs')
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    const payload = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(payload.source).toBe('generate')
    expect(payload.before_replace_content).toContain('old intro extra')
    expect(payload.content).toContain('old intro extra')
    expect(payload.content).toContain('new graphs')
  })

  it('keeps the rewritten result viewable when the heading was deleted', async () => {
    const stream = controlledStream()
    const { container, editorRef } = renderNote()
    await startRegeneration(container, 'Graphs')
    stream.send({ type: 'chapter_text', chapter_id: 2, text: '## Graphs\n\nnew graphs\n', chars: 20 })
    stream.send({ type: 'done', chapter_id: 2, title: 'Graphs', markdown: '## Graphs\n\nnew graphs\n' })
    deleteHeading(editorRef, 'Graphs')
    await stream.finish()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The chapter heading was removed, so nothing was replaced.',
    )
    expect(screen.getByRole('region', { name: 'Graphs' })).toHaveTextContent('new graphs')
    expect(noteHtml(editorRef)).not.toContain('new graphs')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('replaces an unchanged chapter directly, saves once, and one undo restores it', async () => {
    const stream = controlledStream()
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(headingButton(container, 'Graphs')).toBeTruthy())
    await startRegeneration(container, 'Graphs')
    stream.send({ type: 'done', chapter_id: 2, title: 'Graphs', markdown: '## Graphs\n\nnew graphs\n' })
    await stream.finish()

    await waitFor(() => expect(noteHtml(editorRef)).toContain('new graphs'))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))

    act(() => {
      editorRef.current!.getEditor()!.commands.undo()
    })
    expect(noteHtml(editorRef)).toContain('old graphs')
    expect(noteHtml(editorRef)).not.toContain('new graphs')

    const payload = JSON.parse(vi.mocked(fetch).mock.calls[0][1]?.body as string)
    expect(payload.source).toBe('generate')
    expect(payload.content).toContain('new graphs')
  })

  it('shows the version conflict banner in the interface language', async () => {
    setTestLanguage('zh')
    testLocale?.i18n.addResourceBundle(
      'zh',
      'translation',
      {
        'This note changed in another place': '这篇笔记在其他地方被修改了',
        'Your copy is based on version {{client}}, and the saved version is now {{server}}. Choose which one to keep.':
          '你的副本基于版本 {{client}}，已保存的版本现在是 {{server}}。请选择保留哪一个。',
        'Keep my version': '保留我的版本',
        'Load the saved version': '加载已保存的版本',
      },
      true,
      true,
    )
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 409,
      headers: new Headers({ 'X-Server-Version': '4' }),
      json: async () => ({ detail: 'Version conflict' }),
    } as Response)
    const { editorRef } = renderNote()
    await waitFor(() => expect(editorRef.current).toBeTruthy())
    act(() => editorRef.current?.setContent('# Lecture\n\n## Intro\n\nlocal edit'))
    let saved: boolean | undefined
    await act(async () => {
      saved = await editorRef.current?.save()
    })
    expect(saved).toBe(false)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('这篇笔记在其他地方被修改了')
    expect(alert).toHaveTextContent('你的副本基于版本 3，已保存的版本现在是 4。请选择保留哪一个。')
    expect(within(alert).getByRole('button', { name: '保留我的版本' })).toBeVisible()
    expect(within(alert).getByRole('button', { name: '加载已保存的版本' })).toBeVisible()
  })

  testChineseErrors(
    'shows the recovery advice from a chapter error once',
    async (message, expected) => {
      const stream = controlledStream()
      const { container } = renderNote()
      await startRegeneration(container, 'Intro')
      await stream.fail(message)
      expect(await screen.findByText(expected)).toBeVisible()
    },
    [
      'Chapter regeneration failed; the chapter was left unchanged. Please try again.',
      '本章重新生成失败，内容保持原样，请重试。',
    ],
  )

  it('shows the sign-in step once when the chapter provider rejects its login', async () => {
    setTestLanguage('zh')
    const stream = controlledStream()
    const { container } = renderNote()
    await startRegeneration(container, 'Intro')
    await stream.fail("Agent Provider 'codex' rejected its local login: not logged in")
    expect(await screen.findByText('Agent Provider“codex”本地登录失败：not logged in。请重新登录。')).toBeVisible()
  })

  it('shows a failed regeneration inline and leaves the section untouched', async () => {
    const stream = controlledStream()
    const { container, editorRef } = renderNote()
    const before = await waitFor(() => {
      expect(headingButton(container, 'Intro')).toBeTruthy()
      return noteHtml(editorRef)
    })
    await startRegeneration(container, 'Intro')
    stream.send({ type: 'chapter_text', chapter_id: 1, text: '## Intro\n\npartial', chars: 17 })
    stream.send({ type: 'error', message: 'Chapter regeneration failed; the chapter was left unchanged.' })
    await stream.fail('Chapter regeneration failed; the chapter was left unchanged.')

    expect(await screen.findByRole('alert')).toHaveTextContent('the chapter was left unchanged')
    expect(noteHtml(editorRef)).toBe(before)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(headingButton(container, 'Intro')).toBeTruthy()
  })

  it('cancels a running regeneration and keeps the current section', async () => {
    const stream = controlledStream()
    const { container, editorRef } = renderNote()
    await waitFor(() => expect(headingButton(container, 'Graphs')).toBeTruthy())
    const before = noteHtml(editorRef)
    await startRegeneration(container, 'Graphs')
    stream.send({ type: 'chapter_text', chapter_id: 2, text: '## Graphs\n\nhalf', chars: 14 })

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(stream.signal()?.aborted).toBe(true)
    expect(screen.queryByRole('region', { name: 'Graphs' })).toBeNull()
    await stream.fail('The operation was aborted.')

    expect(screen.queryByRole('alert')).toBeNull()
    expect(noteHtml(editorRef)).toBe(before)
    expect(headingButton(container, 'Graphs')).toBeTruthy()
  })
})
