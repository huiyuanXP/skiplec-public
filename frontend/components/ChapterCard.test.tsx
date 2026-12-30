import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChapterCard, draftToDisplayMarkdown } from './ChapterCard'
import type { ChapterStreamChapter } from '../types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? '')),
  }),
}))

const chapter = (over: Partial<ChapterStreamChapter>): ChapterStreamChapter => ({
  id: 1,
  title: 'Vectors',
  summary: '',
  maxChars: 3000,
  text: '',
  chars: 0,
  status: 'generating',
  rewriteRounds: 0,
  ...over,
})

describe('ChapterCard draft rendering', () => {
  it('drops the chapter heading and turns source markers into pills', () => {
    const md = draftToDisplayMarkdown('## Vectors\n\nA claim *slides-[12345a6b_009] and a frame *frames-[101:30].')
    expect(md).not.toContain('## Vectors')
    expect(md).toContain('[p.9](#citation-jump?hash=12345a6b&page=9')
    expect(md).toContain('[101:30](#frame-jump?time=101:30)')
  })

  it('renders the draft as formatted markdown instead of raw syntax', () => {
    render(
      <ChapterCard
        chapter={chapter({ text: '## Vectors\n\nA **bold** point', chars: 30 })}
        active
        collapsed={false}
        onToggle={vi.fn()}
      />,
    )
    expect(screen.getByText('bold').tagName).toBe('STRONG')
    expect(screen.queryByText(/\*\*bold\*\*/)).not.toBeInTheDocument()
  })

  it('uses the language of each paragraph as the draft grows', () => {
    const zh = '这是中文草稿，介绍直和骨的字形。'
    const ja = '骨の構造'
    const props = { active: true, collapsed: false, onToggle: vi.fn() }
    const { rerender } = render(<ChapterCard chapter={chapter({ text: zh })} {...props} />)
    rerender(<ChapterCard chapter={chapter({ text: [zh, ja].join('\n\n') })} {...props} />)
    expect(screen.getByText(zh).closest('[lang]')).toHaveAttribute('lang', 'zh-CN')
    expect(screen.getByText(ja)).toHaveAttribute('lang', 'ja')
  })

  it('shows a queued state until the first text arrives', () => {
    const { rerender } = render(<ChapterCard chapter={chapter({})} active collapsed onToggle={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Queued…')
    rerender(<ChapterCard chapter={chapter({ text: '## Vectors\n\nStarted', chars: 20 })} active collapsed onToggle={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Generating…')
  })
})
