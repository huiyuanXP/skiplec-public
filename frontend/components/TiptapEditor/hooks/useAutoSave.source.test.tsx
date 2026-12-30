import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import { markdownToEditorHtml } from '../../../utils/markdownConverter'
import { getDefaultExtensions } from '../extensions'
import { useAutoSave } from './useAutoSave'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../../services/api/client')>('../../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
  }
})

vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  },
)

const INITIAL = '* 甲\n* 乙\n\n1\\. 步骤 $(d+1)\\times(d+1)$\n\n结尾'
const PRESERVED = '* 甲\n* 乙\n\n1\\. 步骤 $(d+1)\\times(d+1)$\n\n'
const FORMULA_BLOCK = '1\\. 步骤 $(d+1)\\times(d+1)$'

const editors: Editor[] = []
const unmounts: Array<() => void> = []

async function createEditor(markdown: string): Promise<Editor> {
  const element = document.body.appendChild(document.createElement('div'))
  const editor = new Editor({
    element,
    extensions: getDefaultExtensions(),
    content: markdownToEditorHtml(markdown),
  })
  editors.push(editor)
  if (!editor.isInitialized) {
    await new Promise<void>((resolve) => {
      editor.on('create', () => resolve())
    })
  }
  return editor
}

function textRange(editor: Editor, text: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null
  editor.state.doc.descendants((node, pos) => {
    if (found) return false
    if (node.isText && node.text?.includes(text)) {
      const from = pos + node.text.indexOf(text)
      found = { from, to: from + text.length }
    }
    return !found
  })
  if (!found) throw new Error(`Text not found: ${text}`)
  return found
}

function appendToText(editor: Editor, text: string, suffix: string) {
  const { to } = textRange(editor, text)
  editor.view.dispatch(editor.state.tr.insertText(suffix, to, to))
}

function replaceText(editor: Editor, text: string, replacement: string) {
  const { from, to } = textRange(editor, text)
  editor.view.dispatch(editor.state.tr.insertText(replacement, from, to))
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

interface PutRequest {
  body: Record<string, unknown>
}

function createServer(initialContent: string, initialVersion = 1) {
  let content = initialContent
  let version = initialVersion
  let failPuts = 0
  const puts: PutRequest[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    const method = (init.method ?? 'GET').toUpperCase()
    if (method === 'GET' && url.endsWith('/content')) {
      return jsonResponse(200, {
        task_id: 'task-1',
        format: 'markdown',
        content,
        version,
        updated_at: null,
      })
    }
    if (method === 'PUT' && url.endsWith('/html_notes/task/task-1/note')) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      puts.push({ body })
      if (failPuts > 0) {
        failPuts -= 1
        return jsonResponse(500, { detail: 'Internal server error' })
      }
      if (body.version !== version) {
        return jsonResponse(409, { detail: 'Version conflict' }, { 'X-Server-Version': String(version) })
      }
      version += 1
      content = String(body.content)
      return jsonResponse(200, { success: true, version, saved_at: '2026-12-28T00:00:00Z' })
    }
    throw new Error(`Unexpected request: ${method} ${url}`)
  })
  return {
    fetchMock,
    puts,
    failNextPut() {
      failPuts += 1
    },
    writeExternally(next: string) {
      version += 1
      content = next
    },
  }
}

function setup(editor: Editor, initialMarkdown: string) {
  const hook = renderHook(() =>
    useAutoSave({
      taskId: 'task-1',
      editor,
      initiallyClean: true,
      initialVersion: 1,
      initialMarkdown,
    }),
  )
  unmounts.push(hook.unmount)
  return hook
}

afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  editors.splice(0).forEach((editor) => editor.destroy())
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('useAutoSave source-preserving saves', () => {
  it('keeps unedited blocks verbatim when a paragraph is edited', async () => {
    const server = createServer(INITIAL)
    vi.stubGlobal('fetch', server.fetchMock)
    const editor = await createEditor(INITIAL)
    const { result } = setup(editor, INITIAL)

    appendToText(editor, '结尾', '加字')
    await act(async () => {
      expect(await result.current.save()).toBe(true)
    })

    expect(server.puts).toHaveLength(1)
    const content = String(server.puts[0].body.content)
    expect(content.startsWith(PRESERVED)).toBe(true)
    expect(content).toContain('结尾加字')
  })

  it('keeps the original blocks after a failed save is retried', async () => {
    const server = createServer(INITIAL)
    server.failNextPut()
    vi.stubGlobal('fetch', server.fetchMock)
    const editor = await createEditor(INITIAL)
    const { result } = setup(editor, INITIAL)

    appendToText(editor, '结尾', '加字')
    await act(async () => {
      expect(await result.current.save()).toBe(false)
    })
    await act(async () => {
      expect(await result.current.save()).toBe(true)
    })

    expect(server.puts).toHaveLength(2)
    for (const put of server.puts) {
      const content = String(put.body.content)
      expect(content.startsWith(PRESERVED)).toBe(true)
      expect(content).toContain('结尾加字')
    }
  })

  it('uses the first saved body as the source for the next edit', async () => {
    const server = createServer(INITIAL)
    vi.stubGlobal('fetch', server.fetchMock)
    const editor = await createEditor(INITIAL)
    const { result } = setup(editor, INITIAL)

    replaceText(editor, '甲', '甲改')
    await act(async () => {
      expect(await result.current.save()).toBe(true)
    })
    const first = String(server.puts[0].body.content)
    expect(first).toContain('* 甲改\n* 乙')
    expect(first).toContain(FORMULA_BLOCK)

    appendToText(editor, '结尾', '加字')
    await act(async () => {
      expect(await result.current.save()).toBe(true)
    })
    const second = String(server.puts[1].body.content)
    expect(second).toContain('* 甲改\n* 乙')
    expect(second).toContain(FORMULA_BLOCK)
    expect(second).toContain('结尾加字')
  })

  it('uses the server body as the source after reloading it on conflict', async () => {
    const serverBody = '* 服务器甲\n* 服务器乙\n\n1\\. 服务器步骤 $(d+1)\\times(d+1)$\n\n服务器结尾'
    const preservedServer = '* 服务器甲\n* 服务器乙\n\n1\\. 服务器步骤 $(d+1)\\times(d+1)$\n\n'
    const server = createServer(INITIAL)
    vi.stubGlobal('fetch', server.fetchMock)
    const editor = await createEditor(INITIAL)
    const { result } = setup(editor, INITIAL)

    server.writeExternally(serverBody)
    appendToText(editor, '结尾', '本地')
    await act(async () => {
      expect(await result.current.save()).toBe(false)
    })
    await waitFor(() => expect(result.current.conflictInfo?.serverVersion).toBe(2))
    await act(async () => {
      await result.current.resolveConflict('theirs')
    })

    appendToText(editor, '服务器结尾', '加字')
    await act(async () => {
      expect(await result.current.save()).toBe(true)
    })

    expect(server.puts).toHaveLength(2)
    const reloaded = server.puts[1].body
    expect(reloaded.version).toBe(2)
    expect(String(reloaded.content).startsWith(preservedServer)).toBe(true)
    expect(String(reloaded.content)).toContain('服务器结尾加字')
  })

  it('keeps the original blocks on a pagehide flush', async () => {
    const server = createServer(INITIAL)
    vi.stubGlobal('fetch', server.fetchMock)
    const editor = await createEditor(INITIAL)
    const { result } = setup(editor, INITIAL)

    appendToText(editor, '结尾', '关页')
    act(() => {
      result.current.triggerSave()
      window.dispatchEvent(new Event('pagehide'))
    })
    await waitFor(() => expect(server.puts).toHaveLength(1))

    const content = String(server.puts[0].body.content)
    expect(content.startsWith(PRESERVED)).toBe(true)
    expect(content).toContain('结尾关页')
  })

  it('keeps $5 in the PUT body when the first item of a two-item list changes', async () => {
    const source = '* 价格 $5\n* 其他项'
    const server = createServer(source)
    vi.stubGlobal('fetch', server.fetchMock)
    const editor = await createEditor(source)
    const { result } = setup(editor, source)

    appendToText(editor, '价格', '补充。')
    await act(async () => {
      expect(await result.current.save()).toBe(true)
    })

    expect(server.puts).toHaveLength(1)
    expect(String(server.puts[0].body.content)).toBe('* 价格补充。 $5\n* 其他项')
  })
})
