import { createRef } from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from '@/services/api'
import { htmlToMarkdown } from '@/utils/markdownConverter'
import { noteSelectionHtml } from '@/utils/selectionUtils'
import { TiptapEditor, type TiptapEditorRef } from './index'

vi.mock('react-i18next', () => import('@/test/localeI18n'))

const editable = (container: HTMLElement) => container.querySelector('.ProseMirror')!

describe('TiptapEditor language', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('updates the language of edited paragraphs without changing saved or copied content or undo', async () => {
    const ref = createRef<TiptapEditorRef>()
    // Longer than both Chinese paragraphs together, so the note stays Japanese.
    const ja = 'これは日本語の段落です。直と骨と海の字形をたしかめます。かたちのちがいをひとつずつ見くらべます。'
    const zh = '这是中文笔记：直骨关海复起角令刃每次'
    const answer = '这是中文解释：直骨关海复起角令刃每次'
    const content = `<p>${ja}</p><p>${zh}</p><p>結論</p><details data-chat-insert open><summary>来自聊天</summary><p>${answer}</p></details>`
    const put = vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json({ version: 2, saved_at: '2026-01-01' }))
    const { container } = render(<TiptapEditor ref={ref} content={content} taskId="mixed" />)
    const root = editable(container)
    await waitFor(() => expect(root).toHaveAttribute('lang', 'ja'))
    const handle = ref.current
    const editor = handle?.getEditor()
    if (!handle || !editor) throw new Error('Expected the editor to be mounted')
    const paragraphs = () =>
      Array.from(root.querySelectorAll('p'))
        .filter((node) => node.textContent)
        .map((node) => node.lang)
    expect(paragraphs()).toEqual(['', 'zh-CN', '', 'zh-CN'])
    expect(editor.getHTML()).not.toMatch(/lang=/)
    expect(htmlToMarkdown(editor.getHTML())).toBe(htmlToMarkdown(content))
    const range = document.createRange()
    range.selectNodeContents(root)
    expect(noteSelectionHtml(range)).not.toMatch(/lang=/)
    const pos = editor.state.doc.child(0).nodeSize + 1
    act(() => editor.view.dispatch(editor.state.tr.insertText('臺灣歷史筆記', pos, pos + zh.length)))
    expect(paragraphs()[1]).toBe('zh-TW')
    await act(async () => {
      await handle.save()
    })
    expect(put).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(put.mock.calls[0][1]?.body)).content).toBe(
      htmlToMarkdown(content.replace(zh, '臺灣歷史筆記')),
    )
    act(() => {
      editor.commands.undo()
    })
    expect(paragraphs()[1]).toBe('zh-CN')
    expect(htmlToMarkdown(editor.getHTML())).toBe(htmlToMarkdown(content))
  })

  it('tags the editable element from its prose, leaving code aside', async () => {
    const content = `<p>這個說明會從資料開始。</p><pre><code>${'const value = load() '.repeat(20)}</code></pre>`
    const { container } = render(<TiptapEditor content={content} />)

    await waitFor(() => expect(editable(container)).toHaveAttribute('lang', 'zh-TW'))
  })

  it('follows replaced content after a pause without reporting an edit', async () => {
    const ref = createRef<TiptapEditorRef>()
    const onChange = vi.fn()
    const { container } = render(<TiptapEditor ref={ref} content="<p>Linear regression.</p>" onChange={onChange} />)
    await waitFor(() => expect(editable(container)).toHaveAttribute('lang', 'en'))
    vi.useFakeTimers()

    act(() => ref.current!.setContent('<p>線形回帰はデータに直線を当てはめます。</p>'))
    expect(editable(container)).toHaveAttribute('lang', 'en')
    expect(editable(container).querySelector('p')).toHaveAttribute('lang', 'ja')
    const document = ref.current!.getJSON()
    onChange.mockClear()
    act(() => vi.advanceTimersByTime(500))

    expect(editable(container)).toHaveAttribute('lang', 'ja')
    expect(editable(container).querySelector('p')).not.toHaveAttribute('lang')
    expect(ref.current!.getJSON()).toEqual(document)
    expect(onChange).not.toHaveBeenCalled()
  })
})
