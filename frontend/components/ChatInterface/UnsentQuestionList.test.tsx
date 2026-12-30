import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { UnsentQuestionList, type UnsentQuestionItem } from './UnsentQuestionList'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

function makeItem(overrides: Partial<UnsentQuestionItem> = {}): UnsentQuestionItem {
  return {
    turnId: 'turn-1',
    text: '为什么引理需要有序？',
    quote: null,
    attachments: [],
    sending: false,
    ...overrides,
  }
}

describe('UnsentQuestionList', () => {
  it('renders nothing when there are no unsent questions', () => {
    const { container } = render(
      <UnsentQuestionList items={[]} onRestore={vi.fn()} onDiscard={vi.fn()} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the title, question text, quote and attachment names', () => {
    render(
      <UnsentQuestionList
        items={[
          makeItem({
            text: '为什么引理需要有序？',
            quote: { html: '<p>见第 3 节</p>', text: '见第 3 节' },
            attachments: [
              { id: 'a1', name: 'notes.pdf' },
              { id: 'a2', name: 'diagram.png' },
            ],
          }),
        ]}
        onRestore={vi.fn()}
        onDiscard={vi.fn()}
      />,
    )

    const region = screen.getByRole('region', { name: 'Unsent questions' })
    expect(within(region).getByText('This question was not sent.')).toBeInTheDocument()

    const question = within(region).getByText('为什么引理需要有序？')
    expect(question).toHaveAttribute('title', '为什么引理需要有序？')
    expect(question).toHaveClass('line-clamp-2')
    expect(question).toHaveAttribute('lang', 'zh-CN')

    expect(within(region).getByText('Quote')).toBeInTheDocument()
    expect(within(region).getByText('见第 3 节')).toBeInTheDocument()

    const attachments = within(region).getByRole('list', { name: 'Attachments' })
    expect(within(attachments).getByText('notes.pdf')).toBeInTheDocument()
    expect(within(attachments).getByText('diagram.png')).toBeInTheDocument()
  })

  it('puts a question back or discards it and names the buttons by the question opening', async () => {
    const user = userEvent.setup()
    const onRestore = vi.fn()
    const onDiscard = vi.fn()
    render(
      <UnsentQuestionList
        items={[
          makeItem({ turnId: 'turn-1', text: '第一条问题是什么' }),
          makeItem({ turnId: 'turn-2', text: '第二条问题是什么' }),
        ]}
        onRestore={onRestore}
        onDiscard={onDiscard}
      />,
    )

    const rows = screen.getAllByTestId('unsent-question')
    expect(rows).toHaveLength(2)
    const firstRow = within(rows[0]!)
    const secondRow = within(rows[1]!)
    expect(firstRow.getByRole('button', { name: 'Put back in the input: 第一条问题是什么' })).toBeInTheDocument()
    expect(secondRow.getByRole('button', { name: 'Put back in the input: 第二条问题是什么' })).toBeInTheDocument()
    expect(firstRow.getByRole('button', { name: 'Discard: 第一条问题是什么' })).toBeInTheDocument()

    await user.click(secondRow.getByRole('button', { name: 'Put back in the input: 第二条问题是什么' }))
    expect(onRestore).toHaveBeenCalledWith('turn-2')

    await user.click(firstRow.getByRole('button', { name: 'Discard: 第一条问题是什么' }))
    expect(onDiscard).toHaveBeenCalledWith('turn-1')
  })

  it('disables the buttons while disabled', async () => {
    const user = userEvent.setup()
    const onRestore = vi.fn()
    render(
      <UnsentQuestionList
        items={[makeItem()]}
        disabled
        onRestore={onRestore}
        onDiscard={vi.fn()}
      />,
    )

    const restore = screen.getByRole('button', { name: 'Put back in the input: 为什么引理需要有序？' })
    expect(restore).toBeDisabled()
    await user.click(restore)
    expect(onRestore).not.toHaveBeenCalled()
  })

  it('shows the sending title and no buttons for a question in flight', () => {
    render(
      <UnsentQuestionList
        items={[makeItem({ turnId: 'sending-1', text: '正在发送的问题', sending: true })]}
        onRestore={vi.fn()}
        onDiscard={vi.fn()}
      />,
    )

    expect(screen.getByText('Sending this question…')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
