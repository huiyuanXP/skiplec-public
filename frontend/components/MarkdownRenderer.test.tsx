import { setTestLanguage, testChineseErrors } from '@/test/localeI18n'
import type { ComponentProps } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  emitMineruBlockHover,
  emitMineruBlockSelect,
  MINERU_BLOCK_HOVER_CLASS,
  MINERU_BLOCK_SELECTED_CLASS,
} from '../lib/mineruBlockEvents'
import { MarkdownRenderer } from './MarkdownRenderer'
import { noteSelectionHtml } from '../utils/selectionUtils'
import { getSelectionContent } from '../pages/PaperReader/paperReaderHighlights'
import citationNavigationNote from '../../backend/tests/fixtures/citation-navigation-note.md?raw'

const panzoomInstance = vi.hoisted(() => ({
  destroy: vi.fn(),
  zoomWithWheel: vi.fn(),
}))

vi.mock('@panzoom/panzoom', () => ({
  default: vi.fn(() => panzoomInstance),
}))

vi.mock('../lib/mermaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mermaid')>()),
  renderMermaidSvg: vi.fn(async () => '<svg data-testid="mermaid-svg"></svg>'),
}))

vi.mock('react-i18next', () => import('@/test/localeI18n'))

vi.mock('../lib/imageOrigins', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/imageOrigins')>()),
  isTrustedCrossOrigin: (url: string) => url.startsWith('https://api.example.test/'),
}))


function paperMarkdown(
  blocks: Array<{ pageIndex: number; text: string }>,
  preamble?: string,
): string {
  const pages = new Map<number, string[]>()
  for (const block of blocks) pages.set(block.pageIndex, [...(pages.get(block.pageIndex) ?? []), block.text])
  const lines: string[] = preamble ? [preamble, ''] : []
  for (const pageIndex of [...pages.keys()].sort((a, b) => a - b)) {
    lines.push(`<!-- page ${pageIndex + 1} -->`, '', ...pages.get(pageIndex)!.flatMap((text) => [text, '']))
  }
  return lines.join('\n')
}

describe('MarkdownRenderer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    emitMineruBlockSelect(null)
    emitMineruBlockHover(null)
  })

  describe('Basic Rendering', () => {
    it('should render markdown content', async () => {
      const content = '# Hello World\n\nThis is a test.'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        expect(screen.getByText('Hello World')).toBeInTheDocument()
      })
    })

    it('should render headers correctly', async () => {
      const content = '# H1 Header\n## H2 Header\n### H3 Header'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('H1 Header')
      })
    })

    it('should render bold text', async () => {
      const content = 'This is **bold** text.'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const boldElement = screen.getByText('bold')
        expect(boldElement.tagName).toBe('STRONG')
      })
    })

    it('should render italic text', async () => {
      const content = 'This is *italic* text.'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const italicElement = screen.getByText('italic')
        expect(italicElement.tagName).toBe('EM')
      })
    })

    it('should render lists', async () => {
      const content = '- Item 1\n- Item 2\n- Item 3'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const listItems = screen.getAllByRole('listitem')
        expect(listItems.length).toBeGreaterThanOrEqual(1)
      })
    })
  })

  it('keeps the image title on the failure alert for copying', async () => {
    render(<MarkdownRenderer content={'![Broken](slides_img/broken.png "Broken title")'} baseImagePath="/api/test/" />)

    fireEvent.error(await screen.findByRole('button', { name: 'Zoom image: Broken' }))
    expect(screen.getByRole('alert')).toHaveAttribute('data-image-title', 'Broken title')
  })

  describe('Image Handling', () => {
    it('should render images with correct base path', async () => {
      const content = '![slide](slides_img/page_001.png)'

      render(<MarkdownRenderer content={content} baseImagePath="/api/notes/task/123/file/" />)

      await waitFor(() => {
        const img = screen.getByRole('button', { name: 'Zoom image: slide' })
        expect(img).toHaveAttribute('src')
        expect(img.getAttribute('src')).toContain('/api/notes/task/123/file/slides_img/page_001.png')
      })
    })

    it('should handle relative image paths', async () => {
      const content = '![frame](frames/frame_00_30.jpg)'

      render(<MarkdownRenderer content={content} baseImagePath="/api/notes/task/456/file/" />)

      await waitFor(() => {
        const img = screen.getByRole('button', { name: 'Zoom image: frame' })
        expect(img.tagName).toBe('IMG')
        expect(img.getAttribute('src')).toContain('/api/notes/task/456/file/frames/frame_00_30.jpg')
      })
    })

    it('should handle multiple images', async () => {
      const content = `# Lecture

![slide1](slides_img/page_001.png)

Content between images.

![slide2](slides_img/page_002.png)

![frame](frames/frame_00_30.jpg)
`

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const images = screen.getAllByRole('button', { name: /^Zoom image: / })
        expect(images.length).toBe(3)
      })
    })

    it('should resolve raw HTML image paths relative to the note file endpoint', async () => {
      const content = '<img src="figures/arch.png" alt="architecture diagram" />'

      render(<MarkdownRenderer content={content} baseImagePath="/api/notes/task/789/file/" />)

      await waitFor(() => {
        const img = screen.getByRole('button', { name: 'Zoom image: architecture diagram' })
        expect(img.getAttribute('src')).toContain('/api/notes/task/789/file/figures/arch.png')
      })
    })

    it('should preserve external and data image sources', async () => {
      const content = '![external](https://example.com/a.png)\n\n![inline](data:image/png;base64,abc)'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const images = screen.getAllByRole('button', { name: /^Zoom image: / })
        expect(images[0]).toHaveAttribute('src', 'https://example.com/a.png')
        expect(images[1]).toHaveAttribute('src', 'data:image/png;base64,abc')
      })
    })

    it('opens an image preview when an image is clicked', async () => {
      render(<MarkdownRenderer content="![figure](figures/arch.png)" baseImagePath="/api/notes/task/789/file/" />)

      const inlineImage = await screen.findByRole('button', { name: 'Zoom image: figure' })
      fireEvent.click(inlineImage)

      const dialog = screen.getByRole('dialog', { name: 'Image preview' })
      const previewImage = within(dialog).getByRole('img', { name: 'figure' })
      expect(previewImage.getAttribute('src')).toContain('/api/notes/task/789/file/figures/arch.png')

      fireEvent.click(screen.getByRole('button', { name: 'Close image preview' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
    })

    it('opens an image preview from the keyboard and restores focus to the image on Escape', async () => {
      render(<MarkdownRenderer content="![figure](figures/arch.png)" baseImagePath="/api/notes/task/789/file/" />)

      const image = await screen.findByRole('button', { name: 'Zoom image: figure' })
      image.focus()
      fireEvent.keyDown(image, { key: 'Enter' })
      expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeInTheDocument()
      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
      expect(image).toHaveFocus()

      fireEvent.keyDown(image, { key: ' ' })
      expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Close image preview' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Image preview' })).not.toBeInTheDocument())
      expect(image).toHaveFocus()
    })

    it('shows an alert instead of hiding an image that fails to load', async () => {
      const { container } = render(
        <MarkdownRenderer content="![broken](figures/missing.png)" baseImagePath="/api/notes/task/789/file/" />,
      )

      const image = await screen.findByRole('button', { name: 'Zoom image: broken' })
      fireEvent.error(image)
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('Failed to load image')
      expect(alert).toHaveAttribute('data-image-load-failure')
      expect(alert).toHaveAttribute('data-image-replacement')
      expect(alert).toHaveAttribute('data-image-src', expect.stringContaining('/api/notes/task/789/file/figures/missing.png'))
      expect(alert).toHaveAttribute('data-image-alt', 'broken')
      expect(alert).toHaveClass('select-none')
      expect(container.querySelector('img')).toBeNull()
    })

    it('replaces an image whose authenticated request fails with the alert that keeps its source', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 403 })))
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
      try {
        const { container } = render(
          <MarkdownRenderer
            content="![private](figures/private.png)"
            baseImagePath="https://api.example.test/api/notes/task/789/file/"
          />,
        )

        const alert = await screen.findByRole('alert')
        expect(alert).toHaveTextContent('Failed to load image')
        expect(alert).toHaveAttribute('data-image-replacement')
        expect(alert).toHaveAttribute(
          'data-image-src',
          'https://api.example.test/api/notes/task/789/file/figures/private.png',
        )
        expect(alert).toHaveAttribute('data-image-alt', 'private')
        expect(container.querySelector('img')).toBeNull()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('shows the failure alert with alt text for images without a source', async () => {
      render(
        <MarkdownRenderer
          content={'![Empty desc]()\n\n<img alt="Raw desc">'}
          baseImagePath="/api/notes/task/789/file/"
        />,
      )

      const alerts = await screen.findAllByRole('alert')
      expect(alerts).toHaveLength(2)
      expect(alerts[0]).toHaveTextContent('Failed to load image')
      expect(alerts[0]).toHaveTextContent('Empty desc')
      expect(alerts[1]).toHaveTextContent('Failed to load image')
      expect(alerts[1]).toHaveTextContent('Raw desc')
    })

    it('clears a failed image alert when the source changes', async () => {
      const view = render(
        <MarkdownRenderer content="![broken](figures/missing.png)" baseImagePath="/api/notes/task/789/file/" />,
      )
      fireEvent.error(await screen.findByRole('button', { name: 'Zoom image: broken' }))
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to load image')

      view.rerender(
        <MarkdownRenderer content="![fixed](figures/fixed.png)" baseImagePath="/api/notes/task/789/file/" />,
      )
      expect(await screen.findByRole('button', { name: 'Zoom image: fixed' })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })

  describe('Code Highlighting', () => {
    it('should render code blocks', async () => {
      const content = '```python\ndef hello():\n    print("Hello")\n```'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const codeBlock = document.querySelector('pre code')
        expect(codeBlock).toBeInTheDocument()
      })
    })

    it('should render inline code', async () => {
      const content = 'Use the `console.log()` function.'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const inlineCode = screen.getByText('console.log()')
        expect(inlineCode.tagName).toBe('CODE')
      })
    })

    it('should handle code blocks with language specification', async () => {
      const content = '```javascript\nconst x = 1;\n```'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const codeBlock = document.querySelector('pre code.language-javascript')
        expect(codeBlock).toBeInTheDocument()
      })
    })
  })

  describe('Math Formula Rendering', () => {
    it('should render inline math formulas', async () => {
      const content = 'The formula is $E = mc^2$ in physics.'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      // KaTeX should process the formula
      await waitFor(() => {
        const katexElement = document.querySelector('.katex')
        expect(katexElement).toBeInTheDocument()
      })
    })

    it('should render block math formulas', async () => {
      const content = 'The loss function:\n\n$$L = \\frac{1}{n}\\sum_{i=1}^{n}(y_i - \\hat{y}_i)^2$$'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const katexElement = document.querySelector('.katex')
        expect(katexElement).toBeInTheDocument()
      })
    })

    it('should handle multiple math formulas', async () => {
      const content = `
# Math Lecture

Inline formula: $a^2 + b^2 = c^2$

Block formula:

$$\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}$$

Another inline: $f(x) = x^2$
`

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const katexElements = document.querySelectorAll('.katex')
        expect(katexElements.length).toBeGreaterThanOrEqual(1)
      })
    })

    it('should render MinerU interline equation spans from imported paper notes', async () => {
      const content = '(\\mathcal {R}, a _ {T}) = A _ {\\text { think }} (q, \\mathcal {D})\\tag{1}'

      render(
        <MarkdownRenderer
          content={content}
          baseImagePath="/api/test/"
          mineruBlocks={[
            {
              id: 'p2-b8',
              pageIndex: 2,
              type: 'text',
              bbox: [36, 84, 537, 110],
              text: content,
              mathSpans: [{ type: 'interline_equation', text: content }],
            },
          ]}
        />,
      )

      await waitFor(() => {
        expect(document.querySelector('.katex-display')).toBeInTheDocument()
        expect(screen.getByText('1')).toBeInTheDocument()
      })
    })

    it('should render MinerU inline equation spans without wrapping adjacent prose', async () => {
      const inlineEquation = 'A _ { \\mathrm { t h i n k } }'
      const content = `We employ a thinker agent ${inlineEquation} based on GLM.`

      render(
        <MarkdownRenderer
          content={content}
          baseImagePath="/api/test/"
          mineruBlocks={[
            {
              id: 'p2-b7',
              pageIndex: 2,
              type: 'text',
              bbox: [36, 84, 537, 132],
              text: content,
              mathSpans: [{ type: 'inline_equation', text: inlineEquation }],
            },
          ]}
        />,
      )

      await waitFor(() => {
        expect(screen.getByText(/We employ a thinker agent/)).toBeInTheDocument()
        expect(document.querySelector('.katex')).toBeInTheDocument()
        expect(document.querySelector('.katex-display')).not.toBeInTheDocument()
      })
    })

    it('should ignore single-letter MinerU math spans so prose and block ids stay stable', async () => {
      const content = 'AFLOW: AUTOMATING AGENTIC WORKFLOW GENERATION'

      render(
        <MarkdownRenderer
          content={content}
          baseImagePath="/api/test/"
          mineruBlocks={[
            {
              id: 'p0-title',
              pageIndex: 0,
              type: 'title',
              bbox: [105, 79, 480, 117],
              text: content,
              mathSpans: [
                { type: 'inline_equation', text: 'G' },
                { type: 'inline_equation', text: 'E' },
              ],
            },
          ]}
        />,
      )

      const block = await screen.findByText(content)
      expect(block).toHaveAttribute('data-mineru-block-id', 'p0-title')
      expect(block).not.toHaveTextContent('$$')
      expect(document.querySelector('.katex')).not.toBeInTheDocument()
    })

    it('should render MinerU inline begin-array formulas inside their paragraph', async () => {
      const arrayEquation =
        '\\begin{array} { r } { \\ @ k = \\mathbb { E } _ { \\mathrm { P r o b l e m s } } \\left[ 1 - \\frac { \\binom { n - c } { k } } { \\binom { n } { k } } \\right] } \\end{array}'
      const content = `Pass ${arrayEquation}`

      render(
        <MarkdownRenderer
          content={content}
          baseImagePath="/api/test/"
          mineruBlocks={[
            {
              id: 'p6-b1',
              pageIndex: 6,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: content,
              mathSpans: [{ type: 'inline_equation', text: arrayEquation }],
            },
          ]}
        />,
      )

      await waitFor(() => {
        expect(screen.getByText('Pass')).toBeInTheDocument()
        expect(document.querySelector('.katex')).toBeInTheDocument()
        expect(document.querySelector('.katex-display')).not.toBeInTheDocument()
      })
    })

    it('should render bare math formulas inside persisted block translations', async () => {
      const equation =
        '\\begin{array} { r } { \\ @ k = \\mathbb { E } _ { \\mathrm { Problems } } \\left[ 1 - \\frac { \\binom { n - c } { k } } { \\binom { n } { k } } \\right] } \\end{array}'

      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 6, text: 'Evaluation Metrics text' }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p6-b2',
              pageIndex: 6,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: 'Evaluation Metrics text',
            },
          ]}
          blockTranslations={{
            'p6-b2': `用于评估前 \\\\(k\\\\) 个生成代码的功能准确率：Pass ${equation}`,
          }}
        />,
      )

      await waitFor(() => {
        const translation = document.querySelector('.immersive-translate-target-inner')
        expect(translation?.querySelector('.katex-display')).toBeInTheDocument()
        expect(translation?.querySelector('.katex-error')).not.toBeInTheDocument()
      })
    })

    it('should tolerate MinerU formulas with a small number of missing closing braces', async () => {
      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 3, text: 'Active agents' }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p3-b16',
              pageIndex: 3,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: 'Active agents',
            },
          ]}
          blockTranslations={{
            'p3-b16': '激活集合为 \\mathcal{A}_{\\mathrm{active}',
          }}
        />,
      )

      await waitFor(() => {
        const translation = document.querySelector('.immersive-translate-target-inner')
        expect(translation?.querySelector('.katex')).toBeInTheDocument()
        expect(translation?.querySelector('.katex-error')).not.toBeInTheDocument()
      })
    })

    it('should not treat currency-like dollar values as math', async () => {
      render(<MarkdownRenderer content="The cost is $ 0.915 per run." baseImagePath="/api/test/" />)

      await waitFor(() => {
        expect(screen.getByText('The cost is $ 0.915 per run.')).toBeInTheDocument()
        expect(document.querySelector('.katex')).not.toBeInTheDocument()
      })
    })

    it('keeps inline matrices in a sentence as math and leaves the surrounding prose outside KaTeX', async () => {
      const content =
        'column picture rewrites the same system as $x\\begin{bmatrix}2\\\\-1\\end{bmatrix}+y\\begin{bmatrix}-1\\\\2\\end{bmatrix}=\\begin{bmatrix}0\\\\3\\end{bmatrix}$, so solving means $Ax=b$'
      const { container } = render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        expect(screen.getByText(/so solving means/)).toBeInTheDocument()
      })
      const prose = screen.getByText(/so solving means/)
      expect(prose.closest('.katex')).toBeNull()
      expect(container.textContent).not.toContain('$')
      expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2)
      expect(container.querySelector('.katex-error')).toBeNull()
    })
  })

  describe('Styling', () => {
    it('should apply custom className', async () => {
      const content = '# Test'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" className="custom-class" />)

      await waitFor(() => {
        const container = document.querySelector('.custom-class')
        expect(container).toBeInTheDocument()
      })
    })

    it('should have default styling classes', async () => {
      const content = '# Test'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        // Should have prose class for typography styling
        const container = document.querySelector('.prose')
        expect(container).toBeInTheDocument()
      })
    })
  })

  describe('Links', () => {
    it('should render links correctly', async () => {
      const content = 'Visit [Google](https://google.com) for more info.'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const link = screen.getByRole('link', { name: 'Google' })
        expect(link).toHaveAttribute('href', 'https://google.com')
      })
    })

    it('should handle internal links', async () => {
      const content = 'See the [introduction](#introduction) section.'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const link = screen.getByRole('link', { name: 'introduction' })
        expect(link).toHaveAttribute('href', '#introduction')
      })
    })
  })

  describe('Error Handling', () => {
    it('should handle empty content', async () => {
      render(<MarkdownRenderer content="" baseImagePath="/api/test/" />)

      // Should render without errors
      await waitFor(() => {
        expect(document.querySelector('.prose')).toBeInTheDocument()
      })
    })

    it('should handle malformed markdown gracefully', async () => {
      const content = '# Unclosed **bold'

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      // Should render without crashing
      await waitFor(() => {
        expect(screen.getByText(/Unclosed/)).toBeInTheDocument()
      })
    })

    it('should handle malformed math formulas gracefully', async () => {
      const content = 'Invalid formula: $\\invalid{command}$'

      // Should not throw, should render with fallback
      expect(() => {
        render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)
      }).not.toThrow()
    })
  })

  describe('Table of Contents', () => {
    it('should render headers for TOC navigation', async () => {
      const content = `
# Main Title

## Section 1

Content for section 1.

## Section 2

Content for section 2.

### Subsection 2.1

More content.
`

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        expect(screen.getByText('Main Title')).toBeInTheDocument()
        expect(screen.getByText('Section 1')).toBeInTheDocument()
        expect(screen.getByText('Section 2')).toBeInTheDocument()
      })
    })
  })

  describe('Tables', () => {
    it('should render markdown tables', async () => {
      const content = `
| Header 1 | Header 2 |
|----------|----------|
| Cell 1   | Cell 2   |
| Cell 3   | Cell 4   |
`

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        const table = screen.getByRole('table')
        expect(table).toBeInTheDocument()
        expect(screen.getAllByRole('columnheader')).toHaveLength(2)
        expect(screen.getByRole('cell', { name: 'Cell 4' })).toBeInTheDocument()
        expect(table.parentElement).toHaveClass('overflow-x-auto')
        expect(table.parentElement).toHaveClass('mineru-table-scroll-main')
        expect(table.closest('.mineru-table-scroll-frame')).toBeInTheDocument()
        expect(document.querySelector('.mineru-table-scrollbar')).toBeInTheDocument()
      })
    })

    it('should keep the sticky table scrollbar synchronized with the table body', async () => {
      const content = `
| Header 1 | Header 2 | Header 3 |
|----------|----------|----------|
| Cell 1   | Cell 2   | Cell 3   |
`

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      const table = await screen.findByRole('table')
      const tableScroll = table.parentElement as HTMLDivElement
      const stickyScroll = document.querySelector<HTMLDivElement>('.mineru-table-scrollbar')
      expect(stickyScroll).toBeInTheDocument()

      Object.defineProperty(tableScroll, 'scrollWidth', { configurable: true, value: 1200 })
      Object.defineProperty(tableScroll, 'clientWidth', { configurable: true, value: 320 })
      window.dispatchEvent(new Event('resize'))

      tableScroll.scrollLeft = 240
      fireEvent.scroll(tableScroll)
      expect(stickyScroll?.scrollLeft).toBe(240)

      if (stickyScroll) {
        stickyScroll.scrollLeft = 480
        fireEvent.scroll(stickyScroll)
      }
      expect(tableScroll.scrollLeft).toBe(480)
    })

    it('makes an overflowing table frame a named keyboard-scrollable region', async () => {
      const content = `
| Header 1 | Header 2 |
|----------|----------|
| Cell 1   | Cell 2   |
`

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      const table = await screen.findByRole('table')
      const tableScroll = table.parentElement as HTMLDivElement
      Object.defineProperty(tableScroll, 'scrollWidth', { configurable: true, value: 1200 })
      Object.defineProperty(tableScroll, 'clientWidth', { configurable: true, value: 320 })
      window.dispatchEvent(new Event('resize'))

      expect(tableScroll).toHaveAttribute('tabindex', '0')
      expect(tableScroll).toHaveAttribute('role', 'region')
      expect(tableScroll).toHaveAttribute('aria-label', 'Scrollable table')

      Object.defineProperty(tableScroll, 'scrollWidth', { configurable: true, value: 320 })
      window.dispatchEvent(new Event('resize'))

      expect(tableScroll).not.toHaveAttribute('tabindex')
      expect(tableScroll).not.toHaveAttribute('role')
      expect(tableScroll).not.toHaveAttribute('aria-label')
    })

    it('should render raw HTML tables from MinerU markdown exports', async () => {
      const content = `
<table>
  <thead><tr><th>Model</th><th>Score</th></tr></thead>
  <tbody><tr><td>GPT</td><td>98</td></tr></tbody>
</table>
`

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        expect(screen.getByRole('table')).toBeInTheDocument()
        expect(screen.getByRole('columnheader', { name: 'Model' })).toBeInTheDocument()
        expect(screen.getByRole('cell', { name: '98' })).toBeInTheDocument()
      })
    })

    it('should inject MinerU image and table artifacts when note markdown only has page markers', async () => {
      const content = `
Intro text.

<!-- page 2 -->

Figure 1. Pipeline of the LLMs training phase.
`

      render(
        <MarkdownRenderer
          content={content}
          baseImagePath="/api/test/"
          mineruBlocks={[
            {
              id: 'p1-b2',
              pageIndex: 1,
              type: 'image',
              bbox: [66, 69, 508, 208],
              text: '',
              imagePath: 'https://cdn.example.com/figure.jpg',
            },
            {
              id: 'p1-b3',
              pageIndex: 1,
              type: 'table',
              bbox: [36, 84, 537, 265],
              text: '',
              html: '<table><tr><td>Model</td><td>Score</td></tr><tr><td>GPT</td><td>98</td></tr></table>',
            },
          ]}
        />,
      )

      await waitFor(() => {
        const image = screen.getByRole('button', { name: 'Zoom image: Figure from page 2' })
        expect(image).toHaveAttribute('src', 'https://cdn.example.com/figure.jpg')
        expect(image.closest('[data-mineru-block-id]')).toHaveAttribute('data-mineru-block-id', 'p1-b2')
        expect(screen.getByRole('table')).toBeInTheDocument()
        expect(screen.getByRole('cell', { name: '98' })).toBeInTheDocument()
      })
    })

    it('should crop MinerU figures without imagePath via pdfFigureCropper and open preview on click', async () => {
      const originalIO = globalThis.IntersectionObserver
      vi.stubGlobal('IntersectionObserver', undefined)
      try {
        const cropFigure = vi
          .fn()
          .mockResolvedValueOnce('blob:cropped-fig-a')
          .mockResolvedValueOnce('blob:cropped-fig-b')
        const cropper = { cropFigure, destroy: vi.fn() }

        render(
          <MarkdownRenderer
            content={'<!-- page 1 -->\n\nBody paragraph.'}
            baseImagePath="/api/paper_reader/task/t1/file/"
            pdfFigureCropper={cropper}
            mineruPageSizes={{ 0: { width: 612, height: 792 } }}
            mineruBlocks={[
              {
                id: 'p0-fig1',
                pageIndex: 0,
                type: 'image',
                bbox: [50, 100, 350, 260],
                text: 'Figure 1 architecture',
              },
              {
                id: 'p0-fig2',
                pageIndex: 0,
                type: 'chart',
                bbox: [50, 300, 350, 460],
                text: 'Figure 2 ablation',
              },
            ]}
          />,
        )

        const fig1 = await screen.findByRole('button', { name: 'Zoom image: Figure 1 architecture' })
        const fig2 = await screen.findByRole('button', { name: 'Zoom image: Figure 2 ablation' })
        expect(fig1).toHaveAttribute('src', 'blob:cropped-fig-a')
        expect(fig1).toHaveAttribute('data-pdf-crop-page', '0')
        expect(fig1).toHaveAttribute('data-pdf-crop-bbox', '50,100,350,260')
        expect(fig2).toHaveAttribute('src', 'blob:cropped-fig-b')
        expect(cropFigure).toHaveBeenCalledWith({
          pageIndex: 0,
          bbox: [50, 100, 350, 260],
          pageSize: { width: 612, height: 792 },
        })
        expect(cropFigure).toHaveBeenCalledWith({
          pageIndex: 0,
          bbox: [50, 300, 350, 460],
          pageSize: { width: 612, height: 792 },
        })

        fireEvent.click(fig1)
        const dialog = screen.getByRole('dialog', { name: 'Image preview' })
        expect(within(dialog).getByRole('img', { name: 'Figure 1 architecture' })).toHaveAttribute(
          'src',
          'blob:cropped-fig-a',
        )
      } finally {
        vi.stubGlobal('IntersectionObserver', originalIO)
      }
    })

    it('opens a cropped figure without imagePath with no placeholder sourceUrl', async () => {
      const originalIO = globalThis.IntersectionObserver
      vi.stubGlobal('IntersectionObserver', undefined)
      try {
        const onPreviewImage = vi.fn()
        const cropper = {
          cropFigure: vi.fn().mockResolvedValue('blob:cropped-no-image-path'),
          destroy: vi.fn(),
        }

        render(
          <MarkdownRenderer
            content={'<!-- page 1 -->\n\nBody paragraph.'}
            baseImagePath="/api/paper_reader/task/t1/file/"
            pdfFigureCropper={cropper}
            mineruBlocks={[
              {
                id: 'p0-fig-no-path',
                pageIndex: 0,
                type: 'image',
                bbox: [50, 100, 350, 260],
                text: 'Figure without path',
              },
            ]}
            onPreviewImage={onPreviewImage}
          />,
        )

        const figure = await screen.findByRole('button', { name: 'Zoom image: Figure without path' })
        fireEvent.click(figure)

        expect(onPreviewImage).toHaveBeenCalledWith(
          expect.objectContaining({
            src: 'blob:cropped-no-image-path',
            blockId: 'p0-fig-no-path',
            sourceUrl: undefined,
          }),
        )
      } finally {
        vi.stubGlobal('IntersectionObserver', originalIO)
      }
    })

    it('should fall back to AuthImage when pdfFigureCropper fails and imagePath is available', async () => {
      const originalIO = globalThis.IntersectionObserver
      vi.stubGlobal('IntersectionObserver', undefined)
      try {
        const cropper = {
          cropFigure: vi.fn().mockRejectedValue(new Error('pdf load failed')),
          destroy: vi.fn(),
        }

        render(
          <MarkdownRenderer
            content={'<!-- page 1 -->\n\nBody paragraph.'}
            baseImagePath="/api/paper_reader/task/t1/file/"
            pdfFigureCropper={cropper}
            mineruBlocks={[
              {
                id: 'p0-fig-fallback',
                pageIndex: 0,
                type: 'image',
                bbox: [50, 100, 350, 260],
                text: 'Figure fallback',
                imagePath: 'images/fallback.jpg',
              },
            ]}
          />,
        )

        const img = await screen.findByRole('button', { name: 'Zoom image: Figure fallback' })
        expect(cropper.cropFigure).toHaveBeenCalledTimes(1)
        expect(img.getAttribute('src')).toContain('/api/paper_reader/task/t1/file/images/fallback.jpg')
      } finally {
        vi.stubGlobal('IntersectionObserver', originalIO)
      }
    })

    it('should render MinerU table equation tags before raw HTML rendering', async () => {
      const content = '<!-- page 1 -->'

      render(
        <MarkdownRenderer
          content={content}
          baseImagePath="/api/test/"
          mineruBlocks={[
            {
              id: 'p0-b3',
              pageIndex: 0,
              type: 'table',
              bbox: [36, 84, 537, 265],
              text: '',
              html: '<table><tr><td><eq>F_1</eq></td><td>Score</td></tr></table>',
            },
          ]}
        />,
      )

      await waitFor(() => {
        expect(screen.getByRole('table')).toBeInTheDocument()
        expect(document.querySelector('eq')).not.toBeInTheDocument()
        expect(document.querySelector('.mineru-equation')).toHaveTextContent('F_1')
        expect(document.querySelector('.mineru-equation .katex')).toBeInTheDocument()
      })
    })

    it('should render table equations with HTML-escaped comparison operators', async () => {
      render(
        <MarkdownRenderer
          content="<!-- page 1 -->"
          baseImagePath="/api/test/"
          mineruBlocks={[
            {
              id: 'p0-b4',
              pageIndex: 0,
              type: 'table',
              bbox: [36, 84, 537, 265],
              text: '',
              html: '<table><tr><td><eq>t &gt; 1</eq></td></tr></table>',
            },
          ]}
        />,
      )

      await waitFor(() => {
        expect(document.querySelector('.mineru-equation .katex')).toBeInTheDocument()
        expect(document.querySelector('.mineru-equation .katex-error')).toBeNull()
      })
    })

    it('should render persisted translations inside MinerU table cells', async () => {
      render(
        <MarkdownRenderer
          content="<!-- page 1 -->"
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-table',
              pageIndex: 0,
              type: 'table',
              bbox: [36, 84, 537, 265],
              text: '',
              html: '<table><tr><th>Model</th><th>Score</th></tr><tr><td>GPT</td><td>98</td></tr></table>',
            },
          ]}
          blockTranslations={{
            'p0-table:cell:0:0': '模型',
            'p0-table:cell:0:1': '分数',
            'p0-table:cell:1:0': 'GPT 模型',
          }}
        />,
      )

      await waitFor(() => {
        expect(screen.getByRole('table')).toBeInTheDocument()
        expect(screen.getByText('模型')).toHaveClass('immersive-translate-target-inner')
        expect(screen.getByText('分数')).toHaveClass('immersive-translate-target-inner')
        expect(screen.getByText('GPT 模型')).toHaveClass('immersive-translate-target-inner')
      })
    })

    it('renders a per-block retranslate control beside the translation and disables it while running', async () => {
      const onRetranslateBlock = vi.fn()
      const renderWith = (activeTranslationBlockIds: string[] = []) =>
        render(
          <MarkdownRenderer
            content={paperMarkdown([{ pageIndex: 0, text: 'Translated paragraph' }])}
            baseImagePath="/api/test/"
            blockPerLine
            mineruBlocks={[
              {
                id: 'p0-b1',
                pageIndex: 0,
                type: 'text',
                bbox: [36, 84, 537, 160],
                text: 'Translated paragraph',
              },
            ]}
            blockTranslations={{ 'p0-b1': '译文段落' }}
            onRetranslateBlock={onRetranslateBlock}
            activeTranslationBlockIds={activeTranslationBlockIds}
            retranslateBlockLabel={(blockId) => `Retranslate ${blockId}`}
            retranslateBlockHint="Uses the current model"
          />,
        )

      const view = renderWith()
      await waitFor(() => expect(screen.getByText('译文段落')).toBeInTheDocument())
      const control = screen.getByRole('button', { name: 'Retranslate p0-b1' })
      expect(control).toHaveAttribute('data-tooltip', '')
      fireEvent.click(control)
      expect(onRetranslateBlock).toHaveBeenCalledWith('p0-b1')
      view.unmount()

      renderWith(['p0-b1'])
      await waitFor(() => expect(screen.getByText('译文段落')).toBeInTheDocument())
      const busy = screen.getByRole('button', { name: 'Retranslate p0-b1' })
      expect(busy).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByRole('status', { name: 'Translating block' })).toBeInTheDocument()
      onRetranslateBlock.mockClear()
      fireEvent.click(busy)
      expect(onRetranslateBlock).not.toHaveBeenCalled()
    })

    it('keeps the old translation and shows the reason beside the retranslate control after a failure', async () => {
      const onRetranslateBlock = vi.fn()
      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 0, text: 'Translated paragraph' }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-b1',
              pageIndex: 0,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: 'Translated paragraph',
            },
          ]}
          blockTranslations={{ 'p0-b1': '译文段落' }}
          translationFailures={{ 'p0-b1': 'Translation model refused to translate' }}
          onRetranslateBlock={onRetranslateBlock}
          retranslateBlockLabel={(blockId) => `Retranslate ${blockId}`}
        />,
      )

      expect(await screen.findByText('译文段落')).toBeInTheDocument()
      const control = screen.getByRole('button', { name: 'Retranslate p0-b1' })
      expect(control).toHaveAttribute('data-failed', 'true')
      const reason = screen.getByText('Translation model refused to translate')
      expect(reason).toHaveClass('text-muted-foreground')
      expect(reason.parentElement).toHaveAttribute('data-mineru-transient')
      expect(reason.parentElement).toHaveClass('notranslate')
    })

    it('offers a usable retranslate control when the translation equals the source text', async () => {
      const onRetranslateBlock = vi.fn()
      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 0, text: 'Untranslated term' }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-b1',
              pageIndex: 0,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: 'Untranslated term',
            },
          ]}
          blockTranslations={{ 'p0-b1': 'Untranslated term' }}
          onRetranslateBlock={onRetranslateBlock}
          retranslateBlockLabel={(blockId) => `Retranslate ${blockId}`}
        />,
      )

      const control = await screen.findByRole('button', { name: 'Retranslate p0-b1' })
      expect(control).not.toHaveAttribute('aria-disabled', 'true')
      fireEvent.click(control)
      expect(onRetranslateBlock).toHaveBeenCalledWith('p0-b1')
    })

    it('marks retranslate unavailable on a block the settings skip and says why', async () => {
      const onRetranslateBlock = vi.fn()
      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 0, text: 'Translated paragraph' }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            { id: 'p0-b1', pageIndex: 0, type: 'text', bbox: [36, 84, 537, 160], text: 'Translated paragraph' },
          ]}
          blockTranslations={{ 'p0-b1': '译文段落' }}
          onRetranslateBlock={onRetranslateBlock}
          retranslatableBlockIds={[]}
          retranslateUnavailableHint="Settings skip this block"
          retranslateBlockLabel={(blockId) => `Retranslate ${blockId}`}
          retranslateBlockHint="Uses the current model"
        />,
      )

      const control = await screen.findByRole('button', { name: 'Retranslate p0-b1' })
      expect(control).toHaveAttribute('aria-disabled', 'true')
      expect(control).toHaveAttribute('aria-description', 'Settings skip this block')
      expect(control).toHaveClass('text-muted-foreground/40')
      fireEvent.click(control)
      expect(onRetranslateBlock).not.toHaveBeenCalled()
    })
  })

  describe('click-to-translate labels', () => {
    const mineruBlocks = [
      { id: 'p0-b1', pageIndex: 0, type: 'text', bbox: [36, 84, 537, 160] as [number, number, number, number], text: 'First paragraph' },
    ]
    const onTranslateBlock = vi.fn()
    const view = (props: Partial<ComponentProps<typeof MarkdownRenderer>>) => (
      <MarkdownRenderer
        content={paperMarkdown(mineruBlocks)}
        baseImagePath="/api/test/"
        blockPerLine
        mineruBlocks={mineruBlocks}
        clickTranslateBlockIds={['p0-b1']}
        onTranslateBlock={onTranslateBlock}
        {...props}
      />
    )

    it('translates from the label and ignores clicks while the block is pending', () => {
      const onMineruBlockClick = vi.fn()
      const { rerender } = render(view({ onMineruBlockClick }))
      const label = screen.getByRole('button', { name: 'Click to translate' })
      expect(label).toHaveTextContent('Translatable')

      fireEvent.click(label)
      expect(onTranslateBlock.mock.calls).toEqual([['p0-b1']])

      rerender(view({ onMineruBlockClick, activeTranslationBlockIds: ['p0-b1'] }))
      const pending = screen.getByRole('button', { name: 'Translating…' })
      expect(pending).toBe(label)
      expect(pending).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByRole('status', { name: 'Translating block' })).toBeInTheDocument()
      fireEvent.click(pending)
      expect(onTranslateBlock).toHaveBeenCalledTimes(1)
      expect(onMineruBlockClick).not.toHaveBeenCalled()
    })

    it('offers a retry after a failure and drops the label once translated', () => {
      onTranslateBlock.mockClear()
      const { rerender } = render(view({ translationFailures: { 'p0-b1': 'The model returned an empty reply.' } }))
      expect(screen.getByRole('button', { name: 'Click to translate' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Translation failed, click to retry' }))
      expect(onTranslateBlock.mock.calls).toEqual([['p0-b1']])

      rerender(view({ blockTranslations: { 'p0-b1': '第一段' }, clickTranslateBlockIds: [] }))
      expect(screen.queryByRole('button', { name: /translat/i })).toBeNull()
      expect(screen.getByText('第一段')).toBeInTheDocument()
      expect(screen.getByText('第一段').closest('[data-mineru-translation-id]')).toHaveAttribute(
        'data-mineru-translation-id',
        'p0-b1',
      )
    })

    testChineseErrors(
      'shows the reason and recovery for translation and retranslation',
      (message, expected) => {
        const translationFailures = { 'p0-b1': message }
        const { rerender } = render(view({ translationFailures }))
        expect(screen.getByText(expected)).toBeVisible()
        rerender(view({ translationFailures, blockTranslations: { 'p0-b1': '译文' }, onRetranslateBlock: vi.fn() }))
        expect(screen.getByText(expected)).toBeVisible()
      },
      [
        'This model endpoint is unavailable. Refresh the page and select another endpoint.',
        '该模型 Endpoint 已不可用。请刷新页面并选择其他 Endpoint。',
      ],
    )

    it('keeps localized translation failures intact in English', () => {
      const message = 'Translation model returned empty content'
      render(view({ translationFailures: { 'p0-b1': message } }))
      expect(screen.getByText(message)).toBeVisible()
    })

    it('shows the failure reason in muted text beside the retry button', () => {
      render(
        view({
          translationFailures: { 'p0-b1': 'Translation model refused to translate' },
        }),
      )

      const retry = screen.getByRole('button', { name: 'Translation failed, click to retry' })
      expect(screen.getByText('Translation model refused to translate')).toHaveClass('text-muted-foreground')
      expect(retry.parentElement).toHaveAttribute('data-mineru-transient')
      expect(retry.parentElement).toHaveClass('notranslate')
    })

    it('shows the failure reason for a table cell translation', () => {
      render(
        <MarkdownRenderer
          content="<!-- page 1 -->"
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-table',
              pageIndex: 0,
              type: 'table',
              bbox: [36, 84, 537, 265],
              text: '',
              html: '<table><tr><th>Model</th></tr><tr><td>GPT</td></tr></table>',
            },
          ]}
          clickTranslateBlockIds={['p0-table:cell:0:0']}
          translationFailures={{ 'p0-table:cell:0:0': 'Translation model refused to translate' }}
          onTranslateBlock={onTranslateBlock}
        />,
      )

      expect(screen.getByRole('button', { name: 'Translation failed, click to retry' })).toBeInTheDocument()
      expect(screen.getByText('Translation model refused to translate')).toBeInTheDocument()
    })

    it('keeps the block element mounted while translation state changes', () => {
      const { container, rerender } = render(view({}))
      const paragraph = container.querySelector('p')!
      const textNode = paragraph.firstChild

      rerender(view({ activeTranslationBlockIds: ['p0-b1'] }))
      rerender(view({ translationFailures: { 'p0-b1': 'The model returned an empty reply.' } }))
      rerender(view({ blockTranslations: { 'p0-b1': '第一段' }, clickTranslateBlockIds: [] }))

      expect(container.querySelector('p')).toBe(paragraph)
      expect(paragraph.firstChild).toBe(textNode)
    })

    const listItems = [
      'Glycolysis splits glucose in the cytoplasm',
      'The citric acid cycle runs in the matrix',
      'Oxidative phosphorylation yields most ATP',
    ]
    const listBlock = { ...mineruBlocks[0], id: 'p0-list', type: 'list', text: listItems.join(' ') }

    it('keeps each list item on its own block when every item is one', () => {
      const { container } = render(
        <MarkdownRenderer
          content={listItems.map((item) => `- ${item}`).join('\n')}
          baseImagePath="/api/test/"
          mineruBlocks={listItems.map((text, index) => ({ ...listBlock, id: `p0-b${index}`, text }))}
        />,
      )

      expect(
        [...container.querySelectorAll('[data-mineru-block-id]')].map((element) => [
          element.tagName,
          element.getAttribute('data-mineru-block-id'),
        ]),
      ).toEqual([
        ['LI', 'p0-b0'],
        ['LI', 'p0-b1'],
        ['LI', 'p0-b2'],
      ])
    })
  })

  describe('MinerU block linking', () => {
    it('should dispatch hover and click callbacks from matched note blocks without re-render props', async () => {
      const onMineruBlockHover = vi.fn()
      const onMineruBlockClick = vi.fn()
      const text = 'Received 14 January 2024, accepted 5 February 2024, date of publication 13 February 2024'

      render(
        <MarkdownRenderer
          content={text}
          baseImagePath="/api/test/"
          mineruBlocks={[
            {
              id: 'p0-b1',
              pageIndex: 0,
              type: 'text',
              bbox: [33, 61, 455, 71],
              text,
            },
          ]}
          onMineruBlockHover={onMineruBlockHover}
          onMineruBlockClick={onMineruBlockClick}
        />,
      )

      const block = await screen.findByText(text)
      expect(block).toHaveAttribute('data-mineru-block-id', 'p0-b1')

      fireEvent.mouseOver(block)
      expect(onMineruBlockHover).toHaveBeenCalledWith('p0-b1', 'note')

      fireEvent.mouseOut(block)
      expect(onMineruBlockHover).toHaveBeenCalledWith(null, 'note')

      fireEvent.click(block)
      expect(onMineruBlockClick).toHaveBeenCalledWith('p0-b1', 'note')
    })

    it('should apply imperative hover and selection classes from PDF events', async () => {
      const text = 'Digital Object Identifier 10.1109/ACCESS.2024.3365742'

      render(
        <MarkdownRenderer
          content={text}
          baseImagePath="/api/test/"
          mineruBlocks={[
            {
              id: 'p0-b2',
              pageIndex: 0,
              type: 'text',
              bbox: [33, 75, 206, 86],
              text,
            },
          ]}
        />,
      )

      const block = await screen.findByText(text)
      emitMineruBlockHover('p0-b2', 'pdf')
      expect(block).toHaveClass(MINERU_BLOCK_HOVER_CLASS)

      emitMineruBlockSelect('p0-b2', 'pdf')
      expect(block).toHaveClass(MINERU_BLOCK_SELECTED_CLASS)
    })

    it('should render persisted translations under matching MinerU note blocks', async () => {
      const text =
        'In this section, we present the essential aspects associated with tokenization and layer normalization.'

      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 8, text }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p8-b6',
              pageIndex: 8,
              type: 'text',
              bbox: [40, 100, 500, 140],
              text,
            },
          ]}
          blockTranslations={{
            'p8-b6': '在本节中，我们介绍与分词和层归一化相关的核心内容。',
          }}
        />,
      )

      const block = await screen.findByText(text)
      expect(block).toHaveAttribute('data-mineru-block-id', 'p8-b6')
      expect(screen.getByText('在本节中，我们介绍与分词和层归一化相关的核心内容。')).toHaveClass(
        'immersive-translate-target-inner',
      )
      expect(block.querySelector('.immersive-translate-target-wrapper')).toBeInTheDocument()
    })

    it('should render translations for short exact MinerU headings', async () => {
      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 29, text: '6 SUMMARY' }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p29-b3',
              pageIndex: 29,
              type: 'title',
              bbox: [40, 100, 180, 120],
              text: '6 SUMMARY',
            },
          ]}
          blockTranslations={{
            'p29-b3': '6 总结',
          }}
        />,
      )

      const block = await screen.findByText('6 SUMMARY')
      expect(block).toHaveAttribute('data-mineru-block-id', 'p29-b3')
      expect(screen.getByText('6 总结')).toHaveClass('immersive-translate-target-inner')
    })

    it('should render translations for short MinerU headings containing inline formulas', async () => {
      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 2, text: '3.1 Forward process and L _ { T }' }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p2-b8',
              pageIndex: 2,
              type: 'title',
              bbox: [105, 379, 236, 391],
              text: '3.1 Forward process and L _ { T }',
              mathSpans: [{ type: 'inline_equation', text: 'L _ { T }' }],
            },
          ]}
          blockTranslations={{
            'p2-b8': '3.1 前向过程与 $L _ { T }$',
          }}
        />,
      )

      const block = await waitFor(() => {
        const element = document.querySelector('[data-mineru-block-id="p2-b8"]')
        expect(element).not.toBeNull()
        return element!
      })
      expect(block.tagName).toBe('P')
      const translation = await waitFor(() => {
        const element = document.querySelector(
          '[data-mineru-translation-id="p2-b8"] .immersive-translate-target-inner',
        )
        expect(element).not.toBeNull()
        return element
      })
      expect(translation).toHaveTextContent('3.1 前向过程与')
      expect(translation?.querySelector('.katex')).toBeInTheDocument()
    })

    it('should show the failure reason for a short MinerU heading containing an inline formula', async () => {
      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 2, text: '3.1 Forward process and L _ { T }' }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p2-b8',
              pageIndex: 2,
              type: 'title',
              bbox: [105, 379, 236, 391],
              text: '3.1 Forward process and L _ { T }',
              mathSpans: [{ type: 'inline_equation', text: 'L _ { T }' }],
            },
          ]}
          clickTranslateBlockIds={['p2-b8']}
          translationFailures={{ 'p2-b8': 'Translation model refused to translate' }}
          onTranslateBlock={vi.fn()}
        />,
      )

      const block = await waitFor(() => {
        const element = document.querySelector('[data-mineru-block-id="p2-b8"]')
        expect(element).not.toBeNull()
        return element!
      })
      expect(block.tagName).toBe('P')
      expect(screen.getByRole('button', { name: 'Translation failed, click to retry' })).toBeInTheDocument()
      expect(screen.getByText('Translation model refused to translate')).toHaveClass('text-muted-foreground')
    })

    it('keeps a title translation in its own paragraph only when an abstract mentions its words', async () => {
      const title = 'Measuring Rooftop Rainfall Patterns'
      const abstract =
        'We compare rooftop rainfall patterns at three heights using identical gauges mounted above a garden.'
      render(
        <MarkdownRenderer
          content={paperMarkdown([
            { pageIndex: 0, text: title },
            { pageIndex: 0, text: abstract },
          ])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-b1',
              pageIndex: 0,
              type: 'title',
              bbox: [153, 96, 457, 118],
              text: title,
            },
            {
              id: 'p0-b6',
              pageIndex: 0,
              type: 'text',
              bbox: [141, 246, 470, 357],
              text: abstract,
            },
          ]}
          blockTranslations={{
            'p0-b1': '屋顶降雨模式的测量',
            'p0-b6': '我们用花园上方的同款雨量计比较三个高度的屋顶降雨模式。',
          }}
        />,
      )

      await waitFor(() => {
        expect(screen.getAllByText('屋顶降雨模式的测量')).toHaveLength(1)
        expect(screen.getAllByText('我们用花园上方的同款雨量计比较三个高度的屋顶降雨模式。')).toHaveLength(1)
      })
      expect(
        screen.getByText('屋顶降雨模式的测量').closest('[data-mineru-block-id="p0-b1"]'),
      ).not.toBeNull()
    })

    it('keeps an inline array formula paragraph attached to its block and translation', async () => {
      const array =
        '\\begin{array} { r } { \\sigma _ { t } ^ { 2 } = \\beta _ { t } } \\end{array}'
      const content = `We set ${array} to constants.`
      render(
        <MarkdownRenderer
          content={paperMarkdown([{ pageIndex: 2, text: content }])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p2-b11',
              pageIndex: 2,
              type: 'text',
              bbox: [105, 379, 490, 420],
              text: content,
              mathSpans: [{ type: 'inline_equation', text: array }],
            },
          ]}
          blockTranslations={{ 'p2-b11': '我们将 $\\sigma _ { t } ^ { 2 } = \\beta _ { t }$ 设为常数。' }}
        />,
      )

      const block = await waitFor(() => {
        const element = document.querySelector('[data-mineru-block-id="p2-b11"]')
        expect(element).not.toBeNull()
        return element!
      })
      expect(block.tagName).toBe('P')
      expect(block.querySelector('.katex')).toBeInTheDocument()
      await waitFor(() => {
        const translation = document.querySelector(
          '[data-mineru-translation-id="p2-b11"] .immersive-translate-target-inner',
        )
        expect(translation).not.toBeNull()
        expect(translation).toHaveTextContent('我们将')
        expect(translation?.querySelector('.katex')).toBeInTheDocument()
        expect(translation?.querySelector('.katex-error')).toBeNull()
      })
    })

    it('renders a superscript-tagged author paragraph that matches its MinerU block', async () => {
      render(
        <MarkdownRenderer
          content={paperMarkdown([
            { pageIndex: 0, text: 'Robin Example<sup>∗</sup> <sup>‡</sup> author@example.test' },
          ])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-b10',
              pageIndex: 0,
              type: 'text',
              bbox: [40, 100, 500, 120],
              text: 'Robin Example<sup>∗</sup> <sup>‡</sup> author@example.test',
            },
          ]}
          blockTranslations={{ 'p0-b10': '罗宾·艾格赞普尔，邮箱 author@example.test' }}
        />,
      )

      const block = await waitFor(() => {
        const element = document.querySelector('[data-mineru-block-id="p0-b10"]')
        expect(element).not.toBeNull()
        return element!
      })
      expect(block.tagName).toBe('DIV')
      expect(block).toHaveAttribute('data-mineru-block-run', '')
      expect(
        document.querySelector('[data-mineru-translation-id="p0-b10"] .immersive-translate-target-inner'),
      ).toHaveTextContent('罗宾·艾格赞普尔')
    })

    it('mounts one translation and its controls on a MinerU paragraph split by an interline formula', async () => {
      const formula = 'm_t = \\frac{1}{w} \\sum_{j=0}^{w-1} x_{t-j}'
      const text = `For a window containing the most recent observations, we define the mean as ${formula} and report the first sample at which this mean reaches the threshold.`
      const onMineruBlockClick = vi.fn()
      const props: ComponentProps<typeof MarkdownRenderer> = {
        content: paperMarkdown([{ pageIndex: 0, text }]),
        baseImagePath: '/api/test/',
        blockPerLine: true,
        mineruBlocks: [
          {
            id: 'p0-b3',
            pageIndex: 0,
            type: 'text',
            bbox: [36, 84, 537, 160],
            text,
            mathSpans: [{ type: 'interline_equation', text: formula }],
          },
        ],
        blockTranslations: {
          'p0-b3': '对于包含最近观测值的窗口，我们将均值定义为 $$' + formula + '$$，并报告首个样本。',
        },
        blockNotes: { 'p0-b3': '这一段定义了滑动均值。' },
        clickTranslateBlockIds: ['p0-b3'],
        onTranslateBlock: vi.fn(),
        translationFailures: { 'p0-b3': 'Translation model refused to translate' },
        onRetranslateBlock: vi.fn(),
      }
      const { container } = render(<MarkdownRenderer {...props} onMineruBlockClick={onMineruBlockClick} />)

      await waitFor(() => {
        expect(document.querySelectorAll('[data-mineru-block-id="p0-b3"]')).toHaveLength(1)
      })
      const block = document.querySelector<HTMLElement>('[data-mineru-block-id="p0-b3"]')!
      expect(block.tagName).toBe('DIV')
      expect(block).toHaveAttribute('data-mineru-block-run', '')

      const translation = await waitFor(() => {
        const element = document.querySelector<HTMLElement>('[data-mineru-translation-id="p0-b3"]')
        expect(element).not.toBeNull()
        return element!
      })
      expect(translation).toHaveTextContent('对于包含最近观测值的窗口')
      expect(translation.querySelector('.katex')).toBeInTheDocument()

      const sourceFormulas = [...block.querySelectorAll('.katex-display')].filter(
        (element) => !translation.contains(element),
      )
      expect(sourceFormulas).toHaveLength(1)
      expect(container.querySelectorAll('.mineru-translate-label')).toHaveLength(1)
      expect(screen.getAllByText('Translation model refused to translate')).toHaveLength(1)
      expect(container.querySelectorAll('.retranslate-control')).toHaveLength(1)
      expect(container.querySelectorAll('[data-mineru-note]')).toHaveLength(1)

      const paragraphs = [...block.querySelectorAll('p')]
      expect(paragraphs).toHaveLength(2)
      for (const paragraph of paragraphs) fireEvent.click(paragraph)
      fireEvent.click(sourceFormulas[0])
      expect(onMineruBlockClick).toHaveBeenCalledTimes(3)
      for (const call of onMineruBlockClick.mock.calls) {
        expect(call).toEqual(['p0-b3', 'note'])
      }
    })

    it('keeps two split paragraphs that differ only by a formula operator on their own blocks', async () => {
      const firstFormula = 'x + y = 1'
      const secondFormula = 'x - y = 1'
      const firstText = `We take ${firstFormula} and start.`
      const secondText = `We take ${secondFormula} and start.`
      const firstTranslation = '第一段译文'
      const secondTranslation = '第二段译文'
      const secondNote = '第二段的块批注'
      const onMineruBlockClick = vi.fn()
      const onRetranslateBlock = vi.fn()
      render(
        <MarkdownRenderer
          content={paperMarkdown([
            { pageIndex: 0, text: firstText },
            { pageIndex: 0, text: secondText },
          ])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-b0',
              pageIndex: 0,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: firstText,
              mathSpans: [{ type: 'interline_equation', text: firstFormula }],
            },
            {
              id: 'p0-b1',
              pageIndex: 0,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: secondText,
              mathSpans: [{ type: 'interline_equation', text: secondFormula }],
            },
          ]}
          blockTranslations={{ 'p0-b0': firstTranslation, 'p0-b1': secondTranslation }}
          blockNotes={{ 'p0-b1': secondNote }}
          onMineruBlockClick={onMineruBlockClick}
          onRetranslateBlock={onRetranslateBlock}
          retranslateBlockLabel={(blockId) => `Retranslate ${blockId}`}
          retranslateBlockHint="Uses the current model"
        />,
      )

      await waitFor(() => {
        expect(document.querySelectorAll('[data-mineru-block-id="p0-b0"]')).toHaveLength(1)
        expect(document.querySelectorAll('[data-mineru-block-id="p0-b1"]')).toHaveLength(1)
      })
      const firstBlock = document.querySelector<HTMLElement>('[data-mineru-block-id="p0-b0"]')!
      const secondBlock = document.querySelector<HTMLElement>('[data-mineru-block-id="p0-b1"]')!
      expect(firstBlock).toHaveAttribute('data-mineru-block-run', '')
      expect(secondBlock).toHaveAttribute('data-mineru-block-run', '')
      expect(screen.getAllByText(firstTranslation)).toHaveLength(1)
      expect(screen.getAllByText(secondTranslation)).toHaveLength(1)
      expect(screen.getByText(firstTranslation).closest('[data-mineru-block-id]')).toBe(firstBlock)
      expect(screen.getByText(secondTranslation).closest('[data-mineru-block-id]')).toBe(secondBlock)

      const firstFormulaElement = firstBlock.querySelector('.katex-display')!
      const secondFormulaElement = secondBlock.querySelector('.katex-display')!
      expect(firstBlock.querySelectorAll('.katex-display')).toHaveLength(1)
      expect(secondBlock.querySelectorAll('.katex-display')).toHaveLength(1)
      expect(firstFormulaElement.querySelector('annotation')?.textContent).toBe(firstFormula)
      expect(secondFormulaElement.querySelector('annotation')?.textContent).toBe(secondFormula)
      expect(document.querySelectorAll('.retranslate-control')).toHaveLength(2)
      expect(within(secondBlock).getByText(secondNote)).toBeInTheDocument()
      expect(firstBlock.querySelector('[data-mineru-note]')).toBeNull()

      fireEvent.click(secondFormulaElement)
      expect(onMineruBlockClick).toHaveBeenCalledWith('p0-b1', 'note')
      fireEvent.click(screen.getByRole('button', { name: 'Retranslate p0-b1' }))
      expect(onRetranslateBlock).toHaveBeenCalledWith('p0-b1')
    })

    it('aligns three blocks split by formulas when paragraphs repeat the same wording', async () => {
      const firstFormula = 'x + y = 1'
      const secondFormula = 'x - y = 1'
      const firstText = `We impose the constraint ${firstFormula}`
      const middleText = 'for every sample.'
      const secondText = `We impose the constraint ${secondFormula} for every sample.`
      const onMineruBlockClick = vi.fn()
      const onRetranslateBlock = vi.fn()
      render(
        <MarkdownRenderer
          content={paperMarkdown([
            { pageIndex: 0, text: firstText },
            { pageIndex: 0, text: middleText },
            { pageIndex: 0, text: secondText },
          ])}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-b0',
              pageIndex: 0,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: firstText,
              mathSpans: [{ type: 'interline_equation', text: firstFormula }],
            },
            {
              id: 'p0-b1',
              pageIndex: 0,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: middleText,
            },
            {
              id: 'p0-b2',
              pageIndex: 0,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: secondText,
              mathSpans: [{ type: 'interline_equation', text: secondFormula }],
            },
          ]}
          blockTranslations={{
            'p0-b0': '第一段译文',
            'p0-b1': '第二段译文',
            'p0-b2': '第三段译文',
          }}
          blockNotes={{
            'p0-b0': '第一段批注',
            'p0-b1': '第二段批注',
            'p0-b2': '第三段批注',
          }}
          onMineruBlockClick={onMineruBlockClick}
          onRetranslateBlock={onRetranslateBlock}
          retranslateBlockLabel={(blockId) => `Retranslate ${blockId}`}
          retranslateBlockHint="Uses the current model"
        />,
      )

      await waitFor(() => {
        expect(document.querySelectorAll('[data-mineru-block-id]')).toHaveLength(3)
        expect(document.querySelectorAll('[data-mineru-translation-id]')).toHaveLength(3)
        expect(document.querySelectorAll('[data-mineru-note]')).toHaveLength(3)
      })
      const translations = [...document.querySelectorAll<HTMLElement>('[data-mineru-translation-id]')]
      expect(translations.map((element) => element.getAttribute('data-mineru-translation-id'))).toEqual([
        'p0-b0',
        'p0-b1',
        'p0-b2',
      ])
      expect(translations[0]).toHaveTextContent('第一段译文')
      expect(translations[1]).toHaveTextContent('第二段译文')
      expect(translations[2]).toHaveTextContent('第三段译文')

      const notes = [...document.querySelectorAll<HTMLElement>('[data-mineru-note]')]
      expect(notes.map((element) => element.closest('[data-mineru-block-id]')?.getAttribute('data-mineru-block-id'))).toEqual([
        'p0-b0',
        'p0-b1',
        'p0-b2',
      ])
      expect(notes[0]).toHaveTextContent('第一段批注')
      expect(notes[1]).toHaveTextContent('第二段批注')
      expect(notes[2]).toHaveTextContent('第三段批注')

      const firstBlock = document.querySelector<HTMLElement>('[data-mineru-block-id="p0-b0"]')!
      const secondBlock = document.querySelector<HTMLElement>('[data-mineru-block-id="p0-b2"]')!
      const firstFormulaElement = firstBlock.querySelector<HTMLElement>('.katex-display')!
      const secondFormulaElement = secondBlock.querySelector<HTMLElement>('.katex-display')!
      expect(firstFormulaElement.querySelector('annotation')?.textContent).toBe(firstFormula)
      expect(secondFormulaElement.querySelector('annotation')?.textContent).toBe(secondFormula)

      fireEvent.click(firstFormulaElement)
      expect(onMineruBlockClick).toHaveBeenLastCalledWith('p0-b0', 'note')
      fireEvent.click(secondFormulaElement)
      expect(onMineruBlockClick).toHaveBeenLastCalledWith('p0-b2', 'note')
      fireEvent.click(within(secondBlock).getByRole('button', { name: 'Retranslate p0-b2' }))
      expect(onRetranslateBlock).toHaveBeenCalledWith('p0-b2')
    })

    it('keeps a generated paper title off the blocks and maps both formula paragraphs', async () => {
      const plusFormula = 'B^{+}'
      const minusFormula = 'B^{-}'
      const plusText = `Production of ${plusFormula} mesons`
      const minusText = `Production of ${minusFormula} mesons`
      const onMineruBlockClick = vi.fn()
      const onRetranslateBlock = vi.fn()
      const box: [number, number, number, number] = [36, 84, 537, 160]
      const { container } = render(
        <MarkdownRenderer
          content={`# Production of B mesons\n\n<!-- page 1 -->\n\n${plusText}\n\n${minusText}`}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-b0',
              pageIndex: 0,
              type: 'text',
              bbox: box,
              text: plusText,
              mathSpans: [{ type: 'interline_equation', text: plusFormula }],
            },
            {
              id: 'p0-b1',
              pageIndex: 0,
              type: 'text',
              bbox: box,
              text: minusText,
              mathSpans: [{ type: 'interline_equation', text: minusFormula }],
            },
          ]}
          blockTranslations={{ 'p0-b0': '正号段落译文', 'p0-b1': '负号段落译文' }}
          blockNotes={{ 'p0-b0': '正号段落批注', 'p0-b1': '负号段落批注' }}
          clickTranslateBlockIds={['p0-b0', 'p0-b1']}
          onTranslateBlock={vi.fn()}
          onRetranslateBlock={onRetranslateBlock}
          retranslateBlockLabel={(blockId) => `Retranslate ${blockId}`}
          onMineruBlockClick={onMineruBlockClick}
        />,
      )

      await waitFor(() => {
        expect(document.querySelectorAll('[data-mineru-block-id="p0-b0"]')).toHaveLength(1)
        expect(document.querySelectorAll('[data-mineru-block-id="p0-b1"]')).toHaveLength(1)
      })
      const heading = container.querySelector('h1')!
      expect(heading).toHaveTextContent('Production of B mesons')
      expect(heading).toHaveAttribute('id', 'production-of-b-mesons')
      expect(heading).not.toHaveAttribute('data-mineru-block-id')
      expect(heading.querySelector('[data-mineru-translation-id]')).toBeNull()
      expect(heading.querySelector('[data-mineru-note]')).toBeNull()
      expect(heading.querySelector('.mineru-translate-label')).toBeNull()

      const plusBlock = container.querySelector<HTMLElement>('[data-mineru-block-id="p0-b0"]')!
      const minusBlock = container.querySelector<HTMLElement>('[data-mineru-block-id="p0-b1"]')!
      expect(plusBlock.tagName).toBe('DIV')
      expect(minusBlock.tagName).toBe('DIV')
      expect(screen.getAllByText('正号段落译文')).toHaveLength(1)
      expect(screen.getAllByText('负号段落译文')).toHaveLength(1)
      expect(screen.getAllByText('正号段落批注')).toHaveLength(1)
      expect(screen.getAllByText('负号段落批注')).toHaveLength(1)
      expect(within(plusBlock).getByText('正号段落译文').closest('[data-mineru-block-id]')).toBe(plusBlock)
      expect(within(minusBlock).getByText('负号段落译文').closest('[data-mineru-block-id]')).toBe(minusBlock)
      expect(within(plusBlock).getByText('正号段落批注').closest('[data-mineru-block-id]')).toBe(plusBlock)
      expect(within(minusBlock).getByText('负号段落批注').closest('[data-mineru-block-id]')).toBe(minusBlock)

      const plusFormulaElement = plusBlock.querySelector<HTMLElement>('.katex-display')!
      const minusFormulaElement = minusBlock.querySelector<HTMLElement>('.katex-display')!
      expect(plusBlock.querySelectorAll('.katex-display')).toHaveLength(1)
      expect(minusBlock.querySelectorAll('.katex-display')).toHaveLength(1)
      fireEvent.click(plusFormulaElement)
      fireEvent.click(minusFormulaElement)
      expect(onMineruBlockClick.mock.calls).toEqual([
        ['p0-b0', 'note'],
        ['p0-b1', 'note'],
      ])

      fireEvent.click(within(plusBlock).getByRole('button', { name: 'Retranslate p0-b0' }))
      expect(onRetranslateBlock.mock.calls).toEqual([['p0-b0']])
    })

    it('shows a body paragraph translation when the generated title repeats the body text', async () => {
      const { container } = render(
        <MarkdownRenderer
          content={'# Shared Title\n\n<!-- page 1 -->\n\nShared Title'}
          baseImagePath="/api/test/"
          blockPerLine
          mineruBlocks={[
            {
              id: 'p0-b0',
              pageIndex: 0,
              type: 'text',
              bbox: [36, 84, 537, 160],
              text: 'Shared Title',
            },
          ]}
          blockTranslations={{ 'p0-b0': '正文译文' }}
          blockNotes={{ 'p0-b0': '正文批注' }}
        />,
      )

      await waitFor(() => {
        expect(document.querySelectorAll('[data-mineru-translation-id="p0-b0"]')).toHaveLength(1)
      })
      expect(screen.getAllByText('正文译文')).toHaveLength(1)
      const translationBlock = screen.getByText('正文译文').closest('[data-mineru-block-id]')!
      expect(translationBlock.tagName).toBe('P')
      expect(translationBlock).toHaveAttribute('data-mineru-block-id', 'p0-b0')
      expect(screen.getAllByText('正文批注')).toHaveLength(1)
      expect(screen.getByText('正文批注').closest('[data-mineru-block-id]')).toBe(translationBlock)
      const heading = container.querySelector('h1')!
      expect(heading).not.toHaveAttribute('data-mineru-block-id')
      expect(heading.querySelector('[data-mineru-translation-id]')).toBeNull()
      expect(heading.querySelector('[data-mineru-note]')).toBeNull()
    })
  })

  describe('Note structure', () => {
    it('renders mermaid fences as diagrams and keeps other code blocks as code', async () => {
      const { renderMermaidSvg } = await import('../lib/mermaid')
      const { container } = render(
        <MarkdownRenderer
          content={'```mermaid\ngraph TD\n  A --> B\n```\n\n```python\nprint(1)\n```'}
          baseImagePath="/api/test/"
        />,
      )

      expect(await screen.findByTestId('mermaid-svg')).toBeInTheDocument()
      expect(renderMermaidSvg).toHaveBeenCalledWith('graph TD\n  A --> B', false)
      expect(container.querySelector('code.language-mermaid')).toBeNull()
      expect(container.querySelector('pre code')?.textContent).toContain('print(1)')
    })

    it('scrolls to the heading targeted by an in-note #slug link', async () => {
      const scrollIntoView = vi.fn()
      Element.prototype.scrollIntoView = scrollIntoView
      const { container } = render(
        <MarkdownRenderer
          content={'见 [对齐目标](#人类引导学习一对齐目标rlhf-与-ppo)\n\n## 人类引导学习（一）：对齐目标、RLHF 与 PPO'}
          baseImagePath="/api/test/"
        />,
      )

      fireEvent.click(await screen.findByRole('link', { name: '对齐目标' }))
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      expect(scrollIntoView.mock.instances[0]).toBe(container.querySelector('h2'))
    })
  })

  describe('Citations', () => {
    it('should render citation pills from data-citation spans and dispatch citation-jump event on click', async () => {
      const jumpListener = vi.fn()
      window.addEventListener('citation-jump', jumpListener)

      render(
        <MarkdownRenderer
          content={citationNavigationNote}
          baseImagePath="/api/test/"
          pdfEntries={[{ hash: 'be1eb014', originalName: 'fixture.pdf', hashName: 'be1eb014.pdf', pages: 4 }]}
        />,
      )

      const button = await screen.findByRole('button', { name: 'p.2' })
      expect(button).toBeInTheDocument()
      expect(button).toHaveClass('citation-pill')
      expect(button).toHaveAttribute('data-citation-hash', 'be1eb014')
      expect(button).toHaveAttribute('data-citation-page', '2')
      expect(button).toHaveAttribute('data-citation-label', 'p.2')

      fireEvent.click(button)
      expect(jumpListener).toHaveBeenCalledTimes(1)
      const eventDetail = jumpListener.mock.calls[0][0].detail
      expect(eventDetail).toEqual({ hash: 'be1eb014', page: 2 })

      window.removeEventListener('citation-jump', jumpListener)
    })

    it('renders explicit video citation capsules, dispatches video-jump and previews the frame', async () => {
      const jumpListener = vi.fn()
      window.addEventListener('video-jump', jumpListener)

      render(
        <MarkdownRenderer
          content={'<span data-video-citation="" data-time="01:30" data-label="Intro" data-video="lecture.mp4"></span>'}
          baseImagePath="/api/test/"
          enableVideoCitations
        />,
      )

      const button = await screen.findByRole('button', { name: 'Jump to Intro in video' })
      expect(button).toHaveClass('citation-pill', 'video-citation-pill')
      expect(button).toHaveAttribute('data-tooltip', '')
      expect(button).not.toHaveAttribute('title')
      expect(button).toHaveAttribute('data-video-time', '90')
      expect(button).toHaveAttribute('data-video-file', 'lecture.mp4')
      expect(button).toHaveTextContent('Intro')

      fireEvent.mouseEnter(button, { clientX: 20, clientY: 20 })
      const preview = await screen.findByAltText('Video frame at Intro')
      expect(preview).toHaveAttribute('src', '/api/test/frames/frame_01_30.jpg')

      fireEvent.click(button)
      expect(jumpListener).toHaveBeenCalledTimes(1)
      expect(jumpListener.mock.calls[0][0].detail).toEqual({
        fileName: 'lecture.mp4',
        time: 90,
        label: 'Intro',
      })

      window.removeEventListener('video-jump', jumpListener)
    })

    it('renders no clickable video capsules by default in shared and offline views', async () => {
      const jumpListener = vi.fn()
      window.addEventListener('video-jump', jumpListener)
      try {
        const { container } = render(
          <MarkdownRenderer
            content={[
              '![Frame](frames/frame_02_15.jpg)',
              '<span data-video-citation="" data-time="90" data-label="Intro" data-video="lecture.mp4"></span>',
            ].join('\n\n')}
            baseImagePath="/api/test/"
          />,
        )

        const image = await screen.findByRole('button', { name: 'Zoom image: Frame' })
        expect(image.getAttribute('src')).toContain('/api/test/frames/frame_02_15.jpg')
        expect(screen.queryAllByRole('button', { name: /Jump to .* in video/ })).toHaveLength(0)
        expect(container.querySelector('[data-video-citation-pill]')).toBeNull()
        expect(screen.getByText('Intro')).toBeInTheDocument()

        fireEvent.click(image)
        expect(jumpListener).not.toHaveBeenCalled()
      } finally {
        window.removeEventListener('video-jump', jumpListener)
      }
    })

    it('adds a clickable time capsule below frame-image screenshots and keeps the image preview', async () => {
      const jumpListener = vi.fn()
      window.addEventListener('video-jump', jumpListener)

      const { container } = render(
        <MarkdownRenderer content={'![Frame](frames/frame_02_15.jpg)'} baseImagePath="/api/test/" enableVideoCitations />,
      )

      const image = await screen.findByRole('button', { name: 'Zoom image: Frame' })
      expect(image.getAttribute('src')).toContain('/api/test/frames/frame_02_15.jpg')
      const button = screen.getByRole('button', { name: 'Jump to 02:15 in video' })
      expect(button).toHaveAttribute('data-video-time', '135')
      expect(container.querySelector('.video-frame-figure')).toContainElement(button)

      fireEvent.mouseEnter(button, { clientX: 20, clientY: 20 })
      expect(screen.queryByAltText('Video frame at 02:15')).not.toBeInTheDocument()

      fireEvent.click(button)
      expect(jumpListener).toHaveBeenCalledTimes(1)
      expect(jumpListener.mock.calls[0][0].detail).toEqual({ fileName: '', time: 135, label: '02:15' })

      fireEvent.click(image)
      expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeInTheDocument()

      window.removeEventListener('video-jump', jumpListener)
    })

    it('should preserve shared citation placeholders until their PDF is attached', async () => {
      render(
        <MarkdownRenderer
          content={
            '<span data-shared-citation-placeholder="" data-page="2" data-label="p.2">Upload your own PDF to restore this page reference.</span>'
          }
          baseImagePath="/api/test/"
        />,
      )

      expect(await screen.findByText('Upload your own PDF to restore this page reference.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'p.2' })).not.toBeInTheDocument()
    })
  })

  describe('Raw HTML sanitization', () => {
    const renderContent = (content: string, props: Partial<React.ComponentProps<typeof MarkdownRenderer>> = {}) =>
      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" {...props} />)

    it('drops iframes, including srcdoc documents that could read same-origin storage', async () => {
      const { container } = renderContent(
        'before\n\n<iframe srcdoc="<script>parent.localStorage.auth_token</script>"></iframe>\n\nafter',
      )
      await screen.findByText('after')
      expect(container.querySelector('iframe')).toBeNull()
    })

    it('drops script elements and their source text', async () => {
      const { container } = renderContent('before\n\n<script>window.__pwned = 1</script>\n\nafter')
      await screen.findByText('after')
      expect(container.querySelector('script')).toBeNull()
      expect(container.textContent).not.toContain('__pwned')
    })

    it('drops style elements and their css text', async () => {
      const { container } = renderContent('before\n\n<style>body{display:none}</style>\n\nafter')
      await screen.findByText('after')
      expect(container.querySelector('style')).toBeNull()
      expect(container.textContent).not.toContain('display:none')
    })

    it('drops forms that could post to an external origin', async () => {
      const { container } = renderContent(
        '<form action="https://evil.example/collect"><button type="submit">Send</button></form>\n\nafter',
      )
      await screen.findByText('after')
      expect(container.querySelector('form')).toBeNull()
      expect(container.querySelector('[action]')).toBeNull()
    })

    it('removes on* event handler attributes', async () => {
      const { container } = renderContent(
        '<img src="x.png" alt="pic" onerror="window.__pwned=1">\n\n<a href="/ok" onclick="window.__pwned=1">link</a>\n\n<span onmouseover="window.__pwned=1">hover</span>',
      )
      await screen.findByText('link')
      expect(container.querySelector('[onerror], [onclick], [onmouseover]')).toBeNull()
      expect(container.querySelector('img')).not.toBeNull()
    })

    it('removes javascript: URLs from links and images', async () => {
      const { container } = renderContent(
        '<a href="javascript:window.__pwned=1">link</a>\n\n<img src="javascript:window.__pwned=1" alt="pic">',
      )
      await screen.findByText('link')
      const unsafe = Array.from(container.querySelectorAll('[href], [src]')).filter((element) =>
        /^\s*javascript:/i.test(element.getAttribute('href') ?? element.getAttribute('src') ?? ''),
      )
      expect(unsafe).toEqual([])
    })

    it('sanitizes raw HTML inside MinerU table blocks', async () => {
      const { container } = renderContent('<!-- page 1 -->\n\nbody', {
        mineruBlocks: [
          {
            id: 'p0-b1',
            pageIndex: 0,
            type: 'table',
            bbox: [36, 84, 537, 265],
            text: '',
            html: '<table><tr><td onclick="window.__pwned=1">98</td></tr></table><iframe srcdoc="<script>1</script>"></iframe><style>td{display:none}</style>',
          },
        ],
      })
      await screen.findByText('98')
      expect(container.querySelector('iframe, style, [onclick]')).toBeNull()
    })

    it('keeps the markup the renderer relies on: math, highlighting, mermaid, citations and MinerU blocks', async () => {
      const { container } = renderContent(
        [
          'Inline $x^2$ and\n\n$$\n\\int_0^1 x\\,dx\n$$',
          '```python\nprint(1)\n```',
          '```mermaid\ngraph TD\n  A --> B\n```',
          '<span data-citation data-hash="be1eb014" data-page="2" data-label="p.2">p.2</span>',
          '<table><tbody><tr><td colspan="2" data-extra="kept">cell</td></tr></tbody></table>',
          '<div class="mineru-artifact" data-mineru-block-id="p0-b9">artifact</div>',
          '![fig](https://cdn.example.com/a.png) [site](https://example.com) ![inline](data:image/png;base64,AAAA)',
        ].join('\n\n'),
        { pdfEntries: [{ hash: 'be1eb014', originalName: 'fixture.pdf', hashName: 'be1eb014.pdf', pages: 4 }] },
      )

      expect(await screen.findByTestId('mermaid-svg')).toBeInTheDocument()
      expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2)
      expect(container.querySelector('.katex-display')).not.toBeNull()
      expect(
        container.querySelector('pre code.language-python .hljs-built_in, pre code.language-python [class^="hljs-"]'),
      ).not.toBeNull()
      expect(screen.getByRole('button', { name: 'p.2' })).toHaveAttribute('data-citation-hash', 'be1eb014')
      const cell = screen.getByRole('cell', { name: 'cell' })
      expect(cell).toHaveAttribute('colspan', '2')
      expect(cell).toHaveAttribute('data-extra', 'kept')
      expect(container.querySelector('div.mineru-artifact[data-mineru-block-id="p0-b9"]')).not.toBeNull()
      expect(screen.getByRole('button', { name: 'Zoom image: fig' })).toHaveAttribute(
        'src',
        'https://cdn.example.com/a.png',
      )
      expect(screen.getByRole('link', { name: 'site' })).toHaveAttribute('href', 'https://example.com')
      expect(screen.getByRole('button', { name: 'Zoom image: inline' }).getAttribute('src')).toMatch(/^data:image\/png/)
    })

    it('shows the next slide preview after the one before it failed to load', async () => {
      const pdfEntries = [{ hash: 'be1eb014', originalName: 'fixture.pdf', hashName: 'be1eb014.pdf', pages: 4 }]
      const view = (page: number) => (
        <MarkdownRenderer
          content={`<span data-citation data-hash="be1eb014" data-page="${page}" data-label="slide">slide</span>`}
          baseImagePath="/api/test/"
          pdfEntries={pdfEntries}
        />
      )
      const { rerender } = render(view(2))
      fireEvent.mouseEnter(await screen.findByRole('button', { name: 'slide' }), { clientX: 20, clientY: 20 })
      const failed = await screen.findByRole('img', { name: 'Slide 2' })
      fireEvent.error(failed)
      expect(failed).not.toBeVisible()

      rerender(view(3))

      expect(await screen.findByRole('img', { name: 'Slide 3' })).toBeVisible()
    })

    it('keeps footnote references and definitions linked', async () => {
      const { container } = renderContent('Claim[^1].\n\n[^1]: Source.')
      await screen.findByText('Source.')
      const ref = container.querySelector('a[data-footnote-ref]') as HTMLAnchorElement
      const target = container.querySelector(ref.getAttribute('href') as string)
      expect(target).not.toBeNull()
    })
  })

  describe('Complex Content', () => {
    it('should handle real lecture note content', async () => {
      const content = `
# Machine Learning Fundamentals

## Table of Contents
- [Introduction](#introduction)
- [Key Concepts](#key-concepts)
- [Math Formulas](#math-formulas)

## Introduction

Welcome to this lecture about machine learning.

![title slide](slides_img/page_001.png)

## Key Concepts

Machine learning is a subset of artificial intelligence that:

- Learns from data
- Improves with experience
- Makes predictions

### Supervised Learning

In supervised learning, we have labeled data.

\`\`\`python
from sklearn.linear_model import LinearRegression
model = LinearRegression()
model.fit(X_train, y_train)
\`\`\`

## Math Formulas

The loss function for linear regression:

$$L = \\frac{1}{n}\\sum_{i=1}^{n}(y_i - \\hat{y}_i)^2$$

Where $y_i$ is the actual value and $\\hat{y}_i$ is the predicted value.

![formula explanation](frames/frame_01_30.jpg)
`

      render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)

      await waitFor(() => {
        expect(screen.getByText('Machine Learning Fundamentals')).toBeInTheDocument()
        // Check for headings - may appear multiple times (TOC links + headings)
        expect(screen.getAllByText('Introduction').length).toBeGreaterThanOrEqual(1)
        expect(screen.getAllByText('Key Concepts').length).toBeGreaterThanOrEqual(1)
      })
    })
  })
})

// Standalone test functions for backward compatibility
export function testMarkdownRendererBasicRendering() {
  // This test ensures the component can be imported and renders
  const content = '# Test'
  expect(() => {
    render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)
  }).not.toThrow()
}

export function testMarkdownRendererWithImages() {
  const content = '![test](test.png)'
  expect(() => {
    render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)
  }).not.toThrow()
}

export function testMarkdownRendererWithMath() {
  const content = 'Formula: $E = mc^2$'
  expect(() => {
    render(<MarkdownRenderer content={content} baseImagePath="/api/test/" />)
  }).not.toThrow()
}

describe('offline media adapters', () => {
  it('uses embedded image data and a PDF-backed citation preview', async () => {
    const embedded = 'data:image/png;base64,aGVsbG8='
    render(
      <MarkdownRenderer
        content={'![Diagram](images/figure.png)\n\n<span data-citation data-hash="paper" data-page="2">p.2</span>'}
        baseImagePath=""
        resolveImageSource={() => embedded}
        renderCitationPreview={(hash, page) => <canvas aria-label={`${hash} page ${page} preview`} />}
      />,
    )
    expect(screen.getByAltText('Diagram')).toHaveAttribute('src', embedded)
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'p.2' }))
    expect(await screen.findByLabelText('paper page 2 preview')).toBeInTheDocument()
  })
})

describe('Chat source-marker block', () => {
  it('renders a collapsible block whose body keeps its citation pill', async () => {
    const stored =
      '<details data-chat-insert open>\n<summary>From Chat</summary>\n\nEntropy measures disorder.\n\n<span data-citation="" data-hash="abc" data-page="2" data-label="p.2"></span>\n\n</details>'
    const { container } = render(<MarkdownRenderer content={stored} baseImagePath="/api/test/" />)
    const details = await waitFor(() => {
      const element = container.querySelector('details[data-chat-insert]')
      expect(element).toBeInTheDocument()
      return element as HTMLDetailsElement
    })
    expect(details.open).toBe(true)
    expect(within(details).getByText('From Chat').tagName).toBe('SUMMARY')
    expect(within(details).getByText('From Chat')).toHaveAttribute('lang', 'en')
    expect(within(details).getByText('Entropy measures disorder.')).toBeInTheDocument()
    expect(within(details).getByRole('button', { name: 'p.2' })).toBeInTheDocument()
  })
})

describe('MarkdownRenderer language', () => {
  const root = (container: HTMLElement) => container.querySelector('.markdown-renderer')

  it("tags its root with the content's language, or the caller's", () => {
    const { container, rerender } = render(<MarkdownRenderer content="線形回帰の手法です。" baseImagePath="/" />)
    expect(root(container)).toHaveAttribute('lang', 'ja')

    rerender(<MarkdownRenderer content="$x^2$" baseImagePath="/" />)
    expect(root(container)).not.toHaveAttribute('lang')

    rerender(<MarkdownRenderer content="線形回帰の手法です。" baseImagePath="/" lang="zh-CN" />)
    expect(root(container)).toHaveAttribute('lang', 'zh-CN')
  })

  const nearest = (element: Element) => element.closest('[lang]')?.getAttribute('lang')

  it('tags foreign blocks once, including Chat replies, and respects authored languages', () => {
    const content = [
      '## 臺灣歷史筆記',
      '这是中文笔记：直骨关海复起角令刃每次',
      '結論',
      'Latin words',
      '- 한자 漢字',
      '> 这是中文段落',
      '| 中文笔记 |\n| --- |\n| 臺灣歷史 |',
      '<p lang="fr">中文笔记</p>',
      '<details data-chat-insert open>\n<summary>来自聊天</summary>\n\n这是中文解释：直骨关海复起角令刃每次\n\n</details>',
    ].join('\n\n')
    const { container } = render(<MarkdownRenderer content={content} baseImagePath="/" lang="ja" />)
    const tags = (selector: string) =>
      Array.from(container.querySelectorAll(selector), (node) => node.getAttribute('lang'))
    expect(tags('h2, li, blockquote, blockquote p, th, td')).toEqual(['zh-TW', 'ko', 'zh-CN', null, 'zh-CN', 'zh-TW'])
    expect(tags('p')).toEqual(['zh-CN', null, null, null, 'fr', 'zh-CN'])
    const range = document.createRange()
    const body = root(container)
    if (!body) throw new Error('Expected the rendered note')
    range.selectNodeContents(body)
    const quoted = document.createElement('div')
    quoted.appendChild(range.cloneContents())
    for (const html of [noteSelectionHtml(range), getSelectionContent(quoted).html]) {
      expect(html).not.toMatch(/lang="(zh|ko)|data-runtime-lang/)
      expect(html).toContain('lang="fr"')
    }
  })

  it('uses the nearest list item as the default for nested items', () => {
    const content = '- 中文笔记\n  - 这也是中文笔记\n  - 骨の構造'
    const { container } = render(<MarkdownRenderer content={content} baseImagePath="/" lang="ja" />)
    const items = Array.from(container.querySelectorAll('li'))
    expect(items.map((node) => node.lang)).toEqual(['zh-CN', '', 'ja'])
  })

  it('follows the text of a paper block note in both read and edit mode', () => {
    const text = 'これは日本語の段落です。'
    const props = {
      content: paperMarkdown([{ pageIndex: 0, text }]),
      baseImagePath: '/',
      blockPerLine: true,
      mineruBlocks: [
        { id: 'b1', type: 'text', pageIndex: 0, bbox: [0, 0, 10, 10] as [number, number, number, number], text },
      ],
      blockNotes: { b1: '直骨关海复起角令刃每次' },
    }
    const { rerender } = render(<MarkdownRenderer {...props} />)
    expect(screen.getByText(props.blockNotes.b1)).toHaveAttribute('lang', 'zh-CN')
    rerender(<MarkdownRenderer {...props} onBlockNoteChange={vi.fn()} />)
    const editor = screen.getByRole('textbox', { name: 'Edit block note' })
    expect(editor).toHaveAttribute('lang', 'zh-CN')
    fireEvent.change(editor, { target: { value: '骨の構造' } })
    expect(editor).toHaveAttribute('lang', 'ja')
  })

  it('shows the pin badge and unpins through its control without clicking the block', () => {
    const text = 'A pinned paragraph.'
    const onUnpinBlock = vi.fn()
    const onMineruBlockClick = vi.fn()
    render(
      <MarkdownRenderer
        content={paperMarkdown([{ pageIndex: 0, text }])}
        baseImagePath="/"
        blockPerLine
        mineruBlocks={[
          { id: 'b1', type: 'text', pageIndex: 0, bbox: [0, 0, 10, 10] as [number, number, number, number], text },
        ]}
        boardBlockIds={['b1']}
        onMineruBlockClick={onMineruBlockClick}
        onUnpinBlock={onUnpinBlock}
      />,
    )
    expect(screen.getByText('Pinned')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Unpin' }))
    expect(onUnpinBlock).toHaveBeenCalledWith('b1')
    expect(onMineruBlockClick).not.toHaveBeenCalled()
  })

  it('shows only the pin badge when no unpin handler is given', () => {
    const text = 'A pinned paragraph.'
    render(
      <MarkdownRenderer
        content={paperMarkdown([{ pageIndex: 0, text }])}
        baseImagePath="/"
        blockPerLine
        mineruBlocks={[
          { id: 'b1', type: 'text', pageIndex: 0, bbox: [0, 0, 10, 10] as [number, number, number, number], text },
        ]}
        boardBlockIds={['b1']}
      />,
    )
    expect(screen.getByText('Pinned')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('uses the interface language for the pin badge, its unpin control and the note editor', () => {
    setTestLanguage('zh')
    const text = 'A pinned paragraph.'
    render(
      <MarkdownRenderer
        content={paperMarkdown([{ pageIndex: 0, text }])}
        baseImagePath="/"
        blockPerLine
        mineruBlocks={[
          { id: 'b1', type: 'text', pageIndex: 0, bbox: [0, 0, 10, 10] as [number, number, number, number], text },
        ]}
        boardBlockIds={['b1']}
        blockNotes={{ b1: '记住这一段' }}
        onBlockNoteChange={vi.fn()}
        onUnpinBlock={vi.fn()}
      />,
    )
    expect(screen.getByText('已固定')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消固定' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '编辑段落批注' })).toBeInTheDocument()
  })

  it('tags the interface text drawn inside Japanese content with the interface language', async () => {
    const texts = [
      '線形回帰の手法です。',
      'これは二つ目の段落です。',
      'これは三つ目の段落です。',
      'これは四つ目の段落です。',
    ]
    const mineruBlocks = texts.map((text, index) => ({
      id: `b${index}`,
      type: 'text',
      pageIndex: 0,
      bbox: [0, index * 10, 10, index * 10 + 10] as [number, number, number, number],
      text,
    }))
    render(
      <MarkdownRenderer
        content={`${paperMarkdown(mineruBlocks)}\n\n![回帰の図です](/figure.png)`}
        baseImagePath="/"
        blockPerLine
        mineruBlocks={mineruBlocks}
        blockTranslations={{ b0: '這個模型會擬合一條直線。' }}
        activeTranslationBlockIds={['b1']}
        translationFailures={{ b2: 'Model unavailable' }}
        clickTranslateBlockIds={['b3']}
        onTranslateBlock={vi.fn()}
        onRetranslateBlock={vi.fn()}
      />,
    )
    fireEvent.error(screen.getByAltText('回帰の図です'))

    expect(nearest(screen.getByRole('button', { name: 'Retranslate block b0' }))).toBe('en')
    expect(nearest(screen.getByRole('status', { name: 'Translating block' }))).toBe('en')
    expect(nearest(screen.getByRole('button', { name: 'Translation failed, click to retry' }))).toBe('en')
    expect(nearest(screen.getByRole('button', { name: 'Click to translate' }))).toBe('en')
    expect(nearest(screen.getByRole('alert'))).toBe('en')
    expect(nearest(screen.getByText('回帰の図です'))).toBe('ja')
    expect(nearest(screen.getByText('這個模型會擬合一條直線。'))).toBe('zh-TW')
  })

  it('leaves the run-time tags out of copies and quotes', async () => {
    const content = [
      '| 項目 | 値 |\n| --- | --- |\n| これは表です | 回帰の手法 |',
      '回帰の手法を参照します。<span data-citation="" data-hash="abc" data-page="2" data-label="p.2"></span>',
    ].join('\n\n')
    const { container } = render(<MarkdownRenderer content={content} baseImagePath="/" />)
    const table = await screen.findByRole('table')
    const tableScroll = table.parentElement as HTMLDivElement
    Object.defineProperty(tableScroll, 'scrollWidth', { configurable: true, value: 1200 })
    Object.defineProperty(tableScroll, 'clientWidth', { configurable: true, value: 320 })
    window.dispatchEvent(new Event('resize'))

    expect(tableScroll).toHaveAttribute('lang', 'en')
    expect(table).toHaveAttribute('lang', 'ja')
    expect(screen.getByRole('button', { name: 'p.2' })).toHaveAttribute('lang', 'en')

    const range = document.createRange()
    range.selectNodeContents(root(container)!)
    const copied = noteSelectionHtml(range)
    expect(copied).toContain('回帰の手法')
    expect(copied).toContain('citation-pill')
    expect(copied).not.toMatch(/lang="en"|data-runtime-lang/)

    const quoted = document.createElement('div')
    quoted.appendChild(range.cloneContents())
    expect(getSelectionContent(quoted).html).not.toMatch(/lang="en"|data-runtime-lang/)

    Object.defineProperty(tableScroll, 'scrollWidth', { configurable: true, value: 320 })
    window.dispatchEvent(new Event('resize'))
    expect(tableScroll).not.toHaveAttribute('lang')
    expect(table).not.toHaveAttribute('lang')
  })

  it('tags each block translation with its own language', () => {
    const block = {
      id: 'b1',
      type: 'text',
      pageIndex: 0,
      bbox: [0, 0, 10, 10] as [number, number, number, number],
      text: 'The model fits a line.',
    }
    const { container } = render(
      <MarkdownRenderer
        content={paperMarkdown([block])}
        baseImagePath="/"
        blockPerLine
        mineruBlocks={[block]}
        blockTranslations={{ b1: '這個模型會擬合一條直線。' }}
      />,
    )

    expect(root(container)).toHaveAttribute('lang', 'en')
    expect(container.querySelector('[data-mineru-translation-id="b1"]')).toHaveAttribute('lang', 'zh-TW')
  })
})
