import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QuotedContextPopup, QuotedContext } from './QuotedContextPopup'

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

// Mock lucide-react icons
vi.mock('lucide-react', () => ({
  X: () => <span data-testid="x-icon" />,
  MessageSquareQuote: () => <span data-testid="quote-icon" />,
  Send: () => <span data-testid="send-icon" />,
}))

describe('QuotedContextPopup', () => {
  const mockContext: QuotedContext = {
    html: '<p>Test <strong>HTML</strong> content</p>',
    text: 'Test HTML content',
  }
  const mockOnConfirm = vi.fn()
  const mockOnDismiss = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should render the popup with correct structure', () => {
    render(<QuotedContextPopup context={mockContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />)

    // Check header
    expect(screen.getByText('Selected from note')).toBeInTheDocument()

    // Check buttons
    expect(screen.getByText('Cancel')).toBeInTheDocument()
    expect(screen.getByText('Add to chat')).toBeInTheDocument()
  })

  it('should render HTML content correctly', () => {
    render(<QuotedContextPopup context={mockContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />)

    // The HTML should be rendered (dangerouslySetInnerHTML)
    // We can check for the text content
    expect(screen.getByText('Test', { exact: false })).toBeInTheDocument()
  })

  it('renders selected HTML through the shared rich-HTML sanitizer', () => {
    const unsafe: QuotedContext = {
      html: '<p>keep</p><style>.leak{display:none}</style><iframe srcdoc="<script>1</script>"></iframe><img src="x.png" alt="pic" onerror="window.__pwned=1">',
      text: 'keep',
    }
    const { container } = render(
      <QuotedContextPopup context={unsafe} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />,
    )

    expect(screen.getByText('keep')).toBeInTheDocument()
    expect(container.querySelector('style, iframe, [onerror]')).toBeNull()
    expect(container.textContent).not.toContain('.leak')
    expect(container.querySelector('img')).not.toBeNull()
  })

  it('should call onConfirm when Add to chat button is clicked', async () => {
    const user = userEvent.setup()

    render(<QuotedContextPopup context={mockContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />)

    const confirmButton = screen.getByText('Add to chat')
    await user.click(confirmButton)

    expect(mockOnConfirm).toHaveBeenCalledTimes(1)
  })

  it('allows editing selected text before confirming when an update handler is provided', async () => {
    const onContextChange = vi.fn()

    render(
      <QuotedContextPopup
        context={mockContext}
        onContextChange={onContextChange}
        onConfirm={mockOnConfirm}
        onDismiss={mockOnDismiss}
      />,
    )

    const editor = screen.getByLabelText('Selected from note')
    fireEvent.change(editor, { target: { value: 'Edited note' } })

    expect(onContextChange).toHaveBeenLastCalledWith({ text: 'Edited note', html: 'Edited note' })
  })

  it('should call onDismiss when Cancel button is clicked', async () => {
    const user = userEvent.setup()

    render(<QuotedContextPopup context={mockContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />)

    const cancelButton = screen.getByText('Cancel')
    await user.click(cancelButton)

    expect(mockOnDismiss).toHaveBeenCalledTimes(1)
  })

  it('should call onDismiss when X button is clicked', async () => {
    const user = userEvent.setup()

    render(<QuotedContextPopup context={mockContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />)

    // Find the X button in the header by its accessible name
    const dismissButton = screen.getByRole('button', { name: 'Dismiss' })
    await user.click(dismissButton)

    expect(mockOnDismiss).toHaveBeenCalledTimes(1)
  })

  it('should display quote icon', () => {
    render(<QuotedContextPopup context={mockContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />)

    expect(screen.getByTestId('quote-icon')).toBeInTheDocument()
  })

  it('should display send icon in confirm button', () => {
    render(<QuotedContextPopup context={mockContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />)

    expect(screen.getByTestId('send-icon')).toBeInTheDocument()
  })

  it('should handle long HTML content with scroll', () => {
    const longContext: QuotedContext = {
      html: '<p>' + 'Very long content. '.repeat(100) + '</p>',
      text: 'Very long content. '.repeat(100),
    }

    render(<QuotedContextPopup context={longContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />)

    // The component should still render without errors
    expect(screen.getByText('Selected from note')).toBeInTheDocument()
  })

  it('should preserve HTML structure in rendered content', () => {
    const htmlContext: QuotedContext = {
      html: '<ul><li>Item 1</li><li>Item 2</li></ul>',
      text: 'Item 1\nItem 2',
    }

    const { container } = render(
      <QuotedContextPopup context={htmlContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />,
    )

    // Check that list items are rendered
    const listItems = container.querySelectorAll('li')
    expect(listItems.length).toBe(2)
  })

  it('should render image content in HTML while text contains description', () => {
    // This tests the scenario where selected content includes an image
    // The HTML shows the image, but text contains the image description
    const imageContext: QuotedContext = {
      html: '<p>Some text</p><img src="slides_img/page_001.png" alt="slide" />',
      text: 'Some text\n\n[Image: This slide shows the main concepts of machine learning.]',
    }

    const { container } = render(
      <QuotedContextPopup context={imageContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />,
    )

    // The HTML should render the image tag
    const images = container.querySelectorAll('img')
    expect(images.length).toBe(1)

    // The component should render without errors
    expect(screen.getByText('Selected from note')).toBeInTheDocument()
  })

  it('should handle context with multiple images', () => {
    const multiImageContext: QuotedContext = {
      html: '<p>Text</p><img src="slides_img/page_001.png" /><img src="frames/frame_01_30.jpg" />',
      text: 'Text\n\n[Image: First image description]\n[Image: Second image description]',
    }

    const { container } = render(
      <QuotedContextPopup context={multiImageContext} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />,
    )

    // Both images should be rendered in the HTML preview
    const images = container.querySelectorAll('img')
    expect(images.length).toBe(2)
  })

  it('tags the Chinese paragraph inside a Japanese quote and keeps the source HTML untouched', () => {
    const zh = '这是中文段落：直骨关海。'
    const ja = 'これは日本語の段落です。直と骨と海の字形をたしかめます。かたちのちがいをひとつずつ見くらべます。'
    const context: QuotedContext = {
      html: `<p>${zh}</p><p>${ja}</p>`,
      text: `${zh}\n${ja}`,
    }
    const { container } = render(
      <QuotedContextPopup context={context} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />,
    )

    const content = container.querySelector('[data-quoted-context-popup] div[lang]')
    expect(content).toHaveAttribute('lang', 'ja')
    if (!content) throw new Error('Expected the quote content')
    const [chineseParagraph, japaneseParagraph] = content.querySelectorAll('p')
    expect(chineseParagraph).toHaveAttribute('lang', 'zh-CN')
    expect(japaneseParagraph).not.toHaveAttribute('lang')
    expect(context.html).toBe(`<p>${zh}</p><p>${ja}</p>`)
  })

  it('tags the Japanese paragraph inside a Chinese quote', () => {
    const zh = '这是中文笔记的段落，用来检查中文字形直骨关海复起角令刃每次的变化，并说明这一段比日文段落更长。'
    const ja = 'これは日本語です。'
    const context: QuotedContext = {
      html: `<p>${zh}</p><p>${ja}</p>`,
      text: `${zh}\n${ja}`,
    }
    const { container } = render(
      <QuotedContextPopup context={context} onConfirm={mockOnConfirm} onDismiss={mockOnDismiss} />,
    )

    const content = container.querySelector('[data-quoted-context-popup] div[lang]')
    expect(content).toHaveAttribute('lang', 'zh-CN')
    if (!content) throw new Error('Expected the quote content')
    const [chineseParagraph, japaneseParagraph] = content.querySelectorAll('p')
    expect(chineseParagraph).not.toHaveAttribute('lang')
    expect(japaneseParagraph).toHaveAttribute('lang', 'ja')
  })
})
