import { setTestLanguage, testLocale, unknownError } from '@/test/localeI18n'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { noteSelectionHtml } from '@/utils/selectionUtils'
import { MessageBubble } from './MessageBubble'

vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? ({
    t: (key: string, options?: Record<string, unknown>) =>
      options
        ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options[name] ?? ''))
        : key,
  }),
}))

describe('MessageBubble', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['The model returned an empty reply. Try again or pick another model.', '模型返回了空的回答。请重试或换用其他模型。'],
    ['An error occurred while generating the response.', '生成回复时出错。请重试或选择其他模型。'],
    ['Upstream request timed out', '上游请求超时。请重试或选择其他模型。'],
    ["Agent Provider 'codex' rejected its local login: not logged in", 'Agent Provider“codex”本地登录失败：not logged in。请重新登录。'],
    [unknownError, unknownError],
  ])('shows the chat error and any recovery step once for %s in Chinese', (error, expected) => {
    setTestLanguage('zh')
    render(<MessageBubble role="assistant" content="Partial answer" status="failed" error={error} />)
    expect(screen.getByRole('status').textContent).toBe(expected)
  })

  it('renders citation spans as clickable buttons and dispatches citation-jump', () => {
    const handleJump = vi.fn()
    window.addEventListener('citation-jump', handleJump)

    render(
      <MessageBubble
        role="assistant"
        content={'See <span data-citation="" data-hash="abc123" data-page="7" data-label="p.7"></span> for details.'}
      />,
    )

    const citationButton = screen.getByRole('button', { name: 'p.7' })
    fireEvent.click(citationButton)

    expect(handleJump).toHaveBeenCalledTimes(1)
    expect(handleJump.mock.calls[0][0]).toMatchObject({
      detail: { hash: 'abc123', page: 7 },
    })

    window.removeEventListener('citation-jump', handleJump)
  })

  it('renders Agent slide markers as page pills that jump to the cited page', () => {
    const handleJump = vi.fn()
    window.addEventListener('citation-jump', handleJump)

    render(
      <MessageBubble
        role="assistant"
        content={
          'The diagram shows a birth-death chain *slides-[AB1234C5_003]*. Rates follow *slides-[1a23b4567c8901de_012]*slides-[ab1234c5_004].'
        }
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'p.3' }))
    expect(handleJump.mock.calls[0][0]).toMatchObject({ detail: { hash: 'ab1234c5', page: 3 } })
    expect(screen.getByRole('button', { name: 'p.12' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'p.4' })).toBeInTheDocument()
    expect(screen.queryByText(/slides-\[|\*/)).not.toBeInTheDocument()

    window.removeEventListener('citation-jump', handleJump)
  })

  it('renders Agent frame markers as time pills that scroll to the frame in the note', () => {
    const frame = document.createElement('img')
    frame.src = 'http://localhost/api/html_notes/task/t1/file/frames/frame_04_30.jpg'
    frame.scrollIntoView = vi.fn()
    document.body.appendChild(frame)

    render(<MessageBubble role="assistant" content={'The board shows the law *frames-[04:30].'} />)

    fireEvent.click(screen.getByRole('button', { name: '04:30' }))
    expect(frame.scrollIntoView).toHaveBeenCalled()
    frame.remove()
  })

  it('keeps normal markdown rendering intact', () => {
    render(<MessageBubble role="assistant" content="**Bold** text" />)

    expect(screen.getByText('Bold')).toBeInTheDocument()
    expect(screen.getByText('text')).toBeInTheDocument()
  })

  it('renders bullet, numbered, nested and task lists with markers and indentation', () => {
    const content = ['- alpha', '', '  3. nested one', '  4. nested two', '', '- [x] done'].join('\n')
    const { container } = render(<MessageBubble role="assistant" content={content} />)

    const ul = container.querySelector('ul')
    expect(ul).toHaveClass('list-disc', 'pl-6')
    const ol = container.querySelector('ol')
    expect(ol).toHaveClass('list-decimal', 'pl-6')
    expect(ol).toHaveAttribute('start', '3')
    expect(screen.getByText('done').closest('li')).toHaveClass('list-none')
  })

  describe.each([false, true])('markdown images (streaming: %s)', (isStreaming) => {
    it.each(['http://images.example/x.png', 'https://images.example/x.png', '//images.example/x.png'])(
      'offers a link instead of loading %s',
      (src) => {
        const { container } = render(
          <MessageBubble role="assistant" content={`![Chart](${src})`} isStreaming={isStreaming} />,
        )
        expect(container.querySelector('img')).toBeNull()
        const link = screen.getByRole('link', { name: 'Chart' })
        expect(link).toHaveAttribute('href', src)
        expect(link).toHaveAttribute('target', '_blank')
        expect(link).toHaveAttribute('rel', 'noopener noreferrer')
      },
    )

    it('uses the address for an empty image label', () => {
      const src = 'https://images.example/x.png?size=large'
      const { container } = render(<MessageBubble role="assistant" content={`![](${src})`} isStreaming={isStreaming} />)
      expect(container.querySelector('img')).toBeNull()
      expect(screen.getByRole('link', { name: src })).toHaveAttribute('href', src)
    })

    it('shows only the label when the image has no source', () => {
      const { container } = render(<MessageBubble role="assistant" content="![Chart]()" isStreaming={isStreaming} />)
      expect(container.querySelector('img, a')).toBeNull()
      expect(screen.getByText('Chart')).toBeInTheDocument()
    })

    it('renders same-origin images inline', () => {
      render(<MessageBubble role="assistant" content="![Chart](/api/chart.png)" isStreaming={isStreaming} />)
      expect(screen.getByRole('img', { name: 'Chart' })).toHaveAttribute('src', '/api/chart.png')
    })

    it('keeps a same-origin image inside its link', () => {
      render(<MessageBubble role="assistant" content="[![Chart](/api/chart.png)](/details)" isStreaming={isStreaming} />)
      const link = screen.getByRole('link')
      expect(link).toHaveAttribute('href', '/details')
      expect(link).toContainElement(screen.getByRole('img', { name: 'Chart' }))
    })

    it('lets the enclosing link handle a linked image', () => {
      const { container } = render(
        <MessageBubble
          role="assistant"
          content="[![Chart](https://images.example/x.png)](/details)"
          isStreaming={isStreaming}
        />,
      )
      expect(container.querySelector('img')).toBeNull()
      expect(screen.getByRole('link')).toHaveAttribute('href', '/details')
      expect(screen.getByRole('link')).toHaveTextContent('Chart')
    })
  })

  describe('note write-back actions', () => {
    it('passes the answer to the insert action and the original paragraph with it to the edit action', () => {
      const onInsertIntoNote = vi.fn()
      const onApplyAsEdit = vi.fn()
      render(
        <MessageBubble
          role="assistant"
          content="New wording."
          rewriteOf="Old wording."
          onInsertIntoNote={onInsertIntoNote}
          onApplyAsEdit={onApplyAsEdit}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Insert into note' }))
      fireEvent.click(screen.getByRole('button', { name: 'Apply as edit' }))
      expect(onInsertIntoNote).toHaveBeenCalledWith('New wording.')
      expect(onApplyAsEdit).toHaveBeenCalledWith('Old wording.', 'New wording.')
    })

    it('shows the edit action only on rewrite answers', () => {
      render(<MessageBubble role="assistant" content="Plain." onInsertIntoNote={vi.fn()} onApplyAsEdit={vi.fn()} />)
      expect(screen.getByRole('button', { name: 'Insert into note' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Apply as edit' })).not.toBeInTheDocument()
    })

    it('shows no actions on user messages or while the answer is still streaming', () => {
      const { rerender } = render(<MessageBubble role="user" content="Question" onInsertIntoNote={vi.fn()} />)
      expect(screen.queryByRole('button', { name: 'Insert into note' })).not.toBeInTheDocument()
      rerender(<MessageBubble role="assistant" content="Partial" isStreaming onInsertIntoNote={vi.fn()} />)
      expect(screen.queryByRole('button', { name: 'Insert into note' })).not.toBeInTheDocument()
    })
  })

  describe('feedback', () => {
    it('offers thumbs on a finished assistant answer and cancels by clicking the active thumb again', () => {
      const onFeedback = vi.fn()
      const { rerender } = render(<MessageBubble role="assistant" content="Answer" onFeedback={onFeedback} />)

      fireEvent.click(screen.getByRole('button', { name: 'Like this answer' }))
      expect(onFeedback).toHaveBeenLastCalledWith('up')

      rerender(
        <MessageBubble
          role="assistant"
          content="Answer"
          feedback={{ rating: 'up' }}
          onFeedback={onFeedback}
        />,
      )
      expect(screen.getByRole('button', { name: 'Like this answer' })).toHaveAttribute('aria-pressed', 'true')
      fireEvent.click(screen.getByRole('button', { name: 'Like this answer' }))
      expect(onFeedback).toHaveBeenLastCalledWith(null)
      fireEvent.click(screen.getByRole('button', { name: 'Dislike this answer' }))
      expect(onFeedback).toHaveBeenLastCalledWith('down')
    })

    it('edits the optional one-line reason and ignores an unchanged one', () => {
      const onFeedback = vi.fn()
      const { rerender } = render(
        <MessageBubble
          role="assistant"
          content="Answer"
          feedback={{ rating: 'down', reason: 'First reason' }}
          onFeedback={onFeedback}
        />,
      )
      const reason = screen.getByTestId('feedback-reason')
      expect(reason).toHaveValue('First reason')
      fireEvent.keyDown(reason, { key: 'Enter' })
      expect(onFeedback).not.toHaveBeenCalled()

      fireEvent.change(reason, { target: { value: '  missed the proof  ' } })
      fireEvent.keyDown(reason, { key: 'Enter' })
      expect(onFeedback).toHaveBeenLastCalledWith('down', 'missed the proof')

      rerender(
        <MessageBubble
          role="assistant"
          content="Answer"
          feedback={{ rating: 'down', reason: 'missed the proof' }}
          onFeedback={onFeedback}
        />,
      )
      fireEvent.change(screen.getByTestId('feedback-reason'), { target: { value: '' } })
      fireEvent.blur(screen.getByTestId('feedback-reason'))
      expect(onFeedback).toHaveBeenLastCalledWith('down', undefined)
    })

    it('keeps feedback off user messages, streaming replies and answers without a handler', () => {
      const { rerender } = render(<MessageBubble role="user" content="Question" onFeedback={vi.fn()} />)
      expect(screen.queryByRole('button', { name: 'Like this answer' })).not.toBeInTheDocument()
      rerender(<MessageBubble role="assistant" content="Typing" isStreaming onFeedback={vi.fn()} />)
      expect(screen.queryByRole('button', { name: 'Like this answer' })).not.toBeInTheDocument()
      rerender(<MessageBubble role="assistant" content="Answer" />)
      expect(screen.queryByRole('button', { name: 'Like this answer' })).not.toBeInTheDocument()
    })
  })

  describe('token usage', () => {
    it('shows prompt and completion token usage on finished assistant replies', () => {
      const { rerender } = render(
        <MessageBubble role="assistant" content="Answer" usage={{ promptTokens: 1200, completionTokens: 340 }} />,
      )

      const usage = screen.getByTestId('message-usage')
      expect(usage).toHaveTextContent('1,200')
      expect(usage).toHaveTextContent('340')

      rerender(
        <MessageBubble role="user" content="Question" usage={{ promptTokens: 1200, completionTokens: 340 }} />,
      )
      expect(screen.queryByTestId('message-usage')).not.toBeInTheDocument()
      rerender(
        <MessageBubble
          role="assistant"
          content="Typing"
          isStreaming
          usage={{ promptTokens: 1200, completionTokens: 340 }}
        />,
      )
      expect(screen.queryByTestId('message-usage')).not.toBeInTheDocument()
      rerender(<MessageBubble role="assistant" content="Answer" />)
      expect(screen.queryByTestId('message-usage')).not.toBeInTheDocument()
    })
  })

  describe('message actions', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)

    beforeEach(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    })

    it('copies the text of an assistant reply and confirms it', async () => {
      render(<MessageBubble role="assistant" content="Entropy measures **uncertainty**." />)

      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))

      expect(writeText).toHaveBeenCalledWith('Entropy measures **uncertainty**.')
      expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
    })

    it('renders mixed paragraphs in their languages and keeps runtime tags out of quotes, copies and inserts', async () => {
      const ja = 'これは日本語の段落です。直と骨と海の字形をたしかめます。'
      const zh = '这是中文回答：直骨关海复起角令刃每次。'
      const content = [ja, zh].join('\n\n')
      const insert = vi.fn()
      render(<MessageBubble role="assistant" content={content} onInsertIntoNote={insert} />)

      expect(screen.getByText(ja).closest('[lang]')).toHaveAttribute('lang', 'ja')
      expect(screen.getByText(zh)).toHaveAttribute('lang', 'zh-CN')
      const range = document.createRange()
      range.selectNode(screen.getByText(zh))
      expect(noteSelectionHtml(range)).toBe('<p>' + zh + '</p>')
      fireEvent.click(screen.getByRole('button', { name: 'Insert into note' }))
      expect(insert).toHaveBeenCalledWith(content)
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
      expect(writeText).toHaveBeenCalledWith(content)
      expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
    })

    it.each([
      ['请解释这个标题里的骨字。', '人体の骨格構造と関節運動', 'ja'],
      ['请帮我翻译下面这句日语。', 'これは何の骨ですか？', 'zh-CN'],
    ])('keeps both languages and the original question when %s precedes %s', async (zh, ja, main) => {
      const content = [zh, ja].join('\n\n')
      const onEdit = vi.fn()
      render(<MessageBubble role="user" content={content} onEdit={onEdit} />)

      const bubble = screen.getByText(main === 'ja' ? ja : zh)
      expect(bubble).toHaveAttribute('lang', main)
      expect(bubble.textContent).toBe(content)
      expect(screen.getByText(zh).closest('[lang]')).toHaveAttribute('lang', 'zh-CN')
      expect(screen.getByText(ja).closest('[lang]')).toHaveAttribute('lang', 'ja')
      const range = document.createRange()
      range.selectNodeContents(bubble)
      expect(noteSelectionHtml(range)).not.toContain('lang=')
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
      expect(writeText).toHaveBeenCalledWith(content)
      expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      expect(onEdit).toHaveBeenCalledTimes(1)
    })

    it('keeps the line breaks of a multi-line question', () => {
      const content = ['请解释这个标题里的骨字。', 'これは何の骨ですか？'].join('\n\n')
      const { container } = render(<MessageBubble role="user" content={content} />)

      const lines = container.querySelector('.whitespace-pre-wrap')
      expect(lines).not.toBeNull()
      expect(lines).toHaveClass('break-words')
      expect(lines?.textContent).toBe(content)
      expect(lines?.textContent).toContain('\n')
    })

    it('leaves an assistant answer without pre-wrap', () => {
      const { container } = render(<MessageBubble role="assistant" content={'First line\n\nSecond line'} />)

      expect(container.querySelector('.whitespace-pre-wrap')).toBeNull()
    })

    it('copies the text of a user question', () => {
      render(<MessageBubble role="user" content="What is entropy?" />)

      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))

      expect(writeText).toHaveBeenCalledWith('What is entropy?')
    })

    it('copies a code block on its own, without the trailing newline', () => {
      render(<MessageBubble role="assistant" content={'Run:\n\n```python\nprint("hi")\n```\n'} />)

      fireEvent.click(screen.getByRole('button', { name: 'Copy code' }))

      expect(writeText).toHaveBeenCalledWith('print("hi")')
    })

    it('does not claim success when the clipboard rejects the write', async () => {
      writeText.mockRejectedValueOnce(new Error('denied'))
      render(<MessageBubble role="user" content="hello" />)

      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))

      await Promise.resolve()
      expect(screen.queryByRole('button', { name: 'Copied' })).not.toBeInTheDocument()
    })

    it('marks a stopped reply and offers Retry', () => {
      const onRetry = vi.fn()
      render(<MessageBubble role="assistant" content="Partial answer" status="stopped" onRetry={onRetry} />)

      expect(screen.getByRole('status')).toHaveTextContent('Stopped')
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(onRetry).toHaveBeenCalledTimes(1)
    })

    it('shows why a reply broke off and hides Retry unless the turn can be retried', () => {
      render(<MessageBubble role="assistant" content="Partial answer" status="failed" error="Proxy error: 503" />)

      expect(screen.getByRole('status')).toHaveTextContent('Proxy error: 503')
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    })

    it('hides actions while the reply is streaming', () => {
      render(<MessageBubble role="assistant" content="Typing" isStreaming />)

      expect(screen.queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument()
    })
  })

  describe('branch navigation and regeneration', () => {
    it('shows sibling navigation only when more than one sibling exists and moves both ways', () => {
      const onPrevious = vi.fn()
      const onNext = vi.fn()
      const { rerender } = render(
        <MessageBubble
          role="assistant"
          content="Second answer"
          branch={{ index: 2, count: 3, onPrevious, onNext }}
        />,
      )

      const position = screen.getByTestId('branch-position')
      expect(position).toHaveTextContent('2/3')
      expect(position).toHaveAttribute('aria-live', 'polite')
      expect(position.id).not.toBe('')
      expect(screen.getByRole('button', { name: 'Previous branch' })).toHaveAttribute(
        'aria-describedby',
        position.id,
      )
      expect(screen.getByRole('button', { name: 'Next branch' })).toHaveAttribute('aria-describedby', position.id)
      fireEvent.click(screen.getByRole('button', { name: 'Previous branch' }))
      fireEvent.click(screen.getByRole('button', { name: 'Next branch' }))
      expect(onPrevious).toHaveBeenCalledTimes(1)
      expect(onNext).toHaveBeenCalledTimes(1)

      rerender(<MessageBubble role="assistant" content="Only answer" branch={{ index: 1, count: 1, onPrevious, onNext }} />)
      expect(screen.queryByTestId('branch-navigator')).not.toBeInTheDocument()
    })

    it('offers Regenerate on a finished assistant answer', () => {
      const onRegenerate = vi.fn()
      render(<MessageBubble role="assistant" content="Answer" onRegenerate={onRegenerate} />)

      fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))

      expect(onRegenerate).toHaveBeenCalledTimes(1)
    })

    it('keeps Regenerate off user messages and streaming answers', () => {
      const { rerender } = render(<MessageBubble role="user" content="Question" onRegenerate={vi.fn()} />)
      expect(screen.queryByRole('button', { name: 'Regenerate' })).not.toBeInTheDocument()
      rerender(<MessageBubble role="assistant" content="Typing" isStreaming onRegenerate={vi.fn()} />)
      expect(screen.queryByRole('button', { name: 'Regenerate' })).not.toBeInTheDocument()
    })
  })
    it('offers Edit on a sent question and calls back with nothing else', () => {
      const onEdit = vi.fn()
      const { rerender } = render(<MessageBubble role="user" content="Question" onEdit={onEdit} />)

      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      expect(onEdit).toHaveBeenCalledTimes(1)

      rerender(<MessageBubble role="assistant" content="Answer" onEdit={onEdit} />)
      expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
      rerender(<MessageBubble role="user" content="Question" isStreaming onEdit={onEdit} />)
      expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    })

  describe('attachments and used sources', () => {
    it('lists the attachments sent with a user message', () => {
      render(
        <MessageBubble
          role="user"
          content="Summarize these"
          attachments={[
            { id: 'att-1', name: 'notes.txt', mime_type: 'text/plain', kind: 'text', size: 12 },
            { id: 'att-2', name: 'diagram.png', mime_type: 'image/png', kind: 'image', size: 34 },
          ]}
        />,
      )

      const list = screen.getByRole('list', { name: 'Attachments' })
      expect(within(list).getByText('notes.txt')).toBeInTheDocument()
      expect(within(list).getByText('diagram.png')).toBeInTheDocument()
    })

    it('shows the sources on finished assistant answers and hides them while streaming', () => {
      const sources = [
        { kind: 'note' as const, id: 'note-1', label: 'Cell Biology', chunks: 2 },
        { kind: 'course' as const, id: 'course-1', label: 'Biology' },
      ]
      const { rerender } = render(
        <MessageBubble role="assistant" content="Answer" sources={sources} isStreaming />,
      )
      expect(screen.queryByTestId('message-sources')).not.toBeInTheDocument()

      rerender(<MessageBubble role="assistant" content="Answer" sources={sources} />)
      expect(screen.getByTestId('message-sources')).toHaveTextContent('Sources')
      expect(screen.getAllByTestId('message-source').map((node) => node.textContent)).toEqual([
        'Cell Biology',
        'Biology',
      ])
    })

    it('shows source and answer truncation markers', () => {
      const sources = [
        { kind: 'note' as const, id: 'note-1', label: 'Cell Biology', chunks: 2, truncated: true },
        { kind: 'course' as const, id: 'course-1', label: 'Biology' },
      ]
      render(<MessageBubble role="assistant" content="Answer" sources={sources} truncated />)

      expect(screen.getAllByTestId('message-source')[0]).toHaveTextContent('(truncated)')
      expect(screen.getByTestId('message-truncated')).toHaveTextContent('Some source content was truncated.')
    })

    it('shows an output limit marker separately from source truncation', () => {
      render(<MessageBubble role="assistant" content="Answer" outputTruncated />)

      expect(screen.getByTestId('message-output-truncated')).toHaveTextContent(
        'The output reached its limit, so this answer is incomplete.',
      )
      expect(screen.queryByTestId('message-truncated')).not.toBeInTheDocument()
    })
  })
  it('tags both sides of the conversation with their language', () => {
    render(
      <>
        <MessageBubble role="user" content="これは何ですか" />
        <MessageBubble role="assistant" content="這是我們的說明。" />
      </>,
    )

    expect(screen.getByText('これは何ですか')).toHaveAttribute('lang', 'ja')
    expect(screen.getByText('這是我們的說明。').closest('[lang]')).toHaveAttribute('lang', 'zh-TW')
  })
})
