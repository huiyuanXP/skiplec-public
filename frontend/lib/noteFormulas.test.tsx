import { render } from '@testing-library/react'
import katex from 'katex'
import { describe, expect, it, vi } from 'vitest'
import translations from '../../backend/tests/llm/note_block_translations.json'
import samples from '../../backend/tests/llm/note_formulas.json'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { markdownToEditorHtml } from '@/utils/markdownConverter'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

interface FormulaSample {
  name: string
  markdown: string
  formulas: string[]
}

const SAMPLES = samples as FormulaSample[]

function editorFormulas(markdown: string): string[] {
  const doc = new DOMParser().parseFromString(markdownToEditorHtml(markdown), 'text/html')
  return Array.from(doc.querySelectorAll('[data-type="inlineMath"]')).map(
    (node) => node.getAttribute('data-latex') ?? '',
  )
}

function readingFormulas(container: Element): Element[] {
  return Array.from(container.querySelectorAll('.katex'))
}

describe.each(SAMPLES)('note formula sample: $name', ({ markdown, formulas }) => {
  it('parses formulas in editor HTML', () => {
    const latex = editorFormulas(markdown)
    expect(latex).toHaveLength(formulas.length)
    for (const value of latex) {
      expect(() => katex.renderToString(value, { throwOnError: true })).not.toThrow()
    }
  })

  it('renders formulas in reading view and translation cards without errors', () => {
    const { container, unmount } = render(<MarkdownRenderer content={markdown} baseImagePath="/files/" />)
    const rendered = readingFormulas(container)
    expect(rendered).toHaveLength(formulas.length)
    for (const formula of rendered) {
      expect(formula.querySelector('annotation')?.textContent?.trim()).toBeTruthy()
    }
    expect(container.querySelectorAll('.katex-error')).toHaveLength(0)
    unmount()
  })
})

describe('escaped currency', () => {
  const markdown = 'Pay \\$5 or \\$10'

  it('keeps escaped prices as text in editor HTML', () => {
    expect(editorFormulas(markdown)).toHaveLength(0)
    const doc = new DOMParser().parseFromString(markdownToEditorHtml(markdown), 'text/html')
    expect(doc.body.textContent).toContain('$5')
    expect(doc.body.textContent).toContain('$10')
  })

  it('keeps escaped prices as text in reading view', () => {
    const { container, unmount } = render(<MarkdownRenderer content={markdown} baseImagePath="/files/" />)
    expect(readingFormulas(container)).toHaveLength(0)
    expect(container.querySelectorAll('.katex-error')).toHaveLength(0)
    expect(container.textContent).toContain('$5')
    expect(container.textContent).toContain('$10')
    unmount()
  })
})

interface TranslationSample {
  name: string
  translated: string
  formulas: number
}

const TRANSLATIONS = translations as TranslationSample[]

describe.each(TRANSLATIONS)('translated note block: $name', ({ translated, formulas }) => {
  it('renders the expected formulas without errors', () => {
    const { container, unmount } = render(<MarkdownRenderer content={translated} baseImagePath="/files/" />)
    expect(readingFormulas(container)).toHaveLength(formulas)
    expect(container.querySelectorAll('.katex-error')).toHaveLength(0)
    unmount()
  })

  it('recognizes the same formulas in editor HTML', () => {
    expect(editorFormulas(translated)).toHaveLength(formulas)
  })
})
