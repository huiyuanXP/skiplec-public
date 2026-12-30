import { describe, expect, it, vi } from 'vitest'
import { parseDownloadFileName, registerCheatSheetApi } from './cheatSheetApi'

function fakeClient() {
  return {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    deleteRequest: vi.fn().mockResolvedValue({ success: true }),
  }
}

describe('cheat sheet API', () => {
  it('lists the sheets of one scope', async () => {
    const client = fakeClient()

    await registerCheatSheetApi(client as never).listCheatSheets({ type: 'course', id: 'c 1' })

    expect(client.get).toHaveBeenCalledWith('/cheatsheets?scope_type=course&scope_id=c+1')
  })

  it('reads one sheet by encoded id', async () => {
    const client = fakeClient()

    await registerCheatSheetApi(client as never).getCheatSheet('a/b')

    expect(client.get).toHaveBeenCalledWith('/cheatsheets/a%2Fb')
  })

  it('posts the scope to queue a generation task', async () => {
    const client = fakeClient()

    await registerCheatSheetApi(client as never).startCheatSheetGeneration({ type: 'note', id: 't1' })

    expect(client.post).toHaveBeenCalledWith('/cheatsheets', { scope: { type: 'note', id: 't1' } })
  })

  it('deletes a sheet through its encoded id', async () => {
    const client = fakeClient()

    await expect(registerCheatSheetApi(client as never).deleteCheatSheet('a/b')).resolves.toEqual({ success: true })

    expect(client.deleteRequest).toHaveBeenCalledWith('/cheatsheets/a%2Fb')
  })

  it('downloads the Markdown attachment and reads the server file name', async () => {
    const body = '# Sheet\n\nBody'
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="cheatsheet-s1.md"; filename*=UTF-8''${encodeURIComponent('内存 速查表.md')}`,
        },
      }),
    )

    const download = await registerCheatSheetApi(fakeClient() as never).downloadCheatSheet('s1')

    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsText(download.blob)
    })
    expect(text).toBe(body)
    expect(download.fileName).toBe('内存 速查表.md')
    expect(fetchMock).toHaveBeenCalledWith('/api/cheatsheets/s1/download', expect.any(Object))
    fetchMock.mockRestore()
  })

  it('surfaces a download failure with the server message', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ detail: 'Cheat sheet not found' }), {
        status: 404,
        statusText: 'Not Found',
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    await expect(registerCheatSheetApi(fakeClient() as never).downloadCheatSheet('missing')).rejects.toMatchObject({
      statusCode: 404,
      message: 'Cheat sheet not found',
    })
    fetchMock.mockRestore()
  })

  it('parses the UTF-8 file name first and falls back to the ASCII name', () => {
    expect(parseDownloadFileName(null, 'fallback.md')).toBe('fallback.md')
    expect(parseDownloadFileName('attachment; filename="a b.md"', 'fallback.md')).toBe('a b.md')
    expect(
      parseDownloadFileName(
        `attachment; filename="fallback.md"; filename*=UTF-8''${encodeURIComponent('笔记.md')}`,
        'fallback.md',
      ),
    ).toBe('笔记.md')
    expect(parseDownloadFileName('attachment; filename*=UTF-8\'\'%E0%A4%A; filename="safe.md"', 'fallback.md')).toBe(
      'safe.md',
    )
  })
})
