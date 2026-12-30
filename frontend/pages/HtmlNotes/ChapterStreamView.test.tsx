import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ChapterStreamState } from '../../types'
import { ChapterStreamView } from './ChapterStreamView'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? '')),
  }),
}))

const state: ChapterStreamState = {
  lectureTitle: 'Linear Algebra',
  stage: null,
  chapters: [
    {
      id: 1,
      title: 'Vectors',
      summary: '',
      maxChars: 3000,
      text: 'Vectors have size',
      chars: 1234,
      status: 'generating',
      rewriteRounds: 0,
    },
    {
      id: 2,
      title: 'Matrices',
      summary: '',
      maxChars: 2000,
      text: 'Matrices done',
      chars: 1800,
      status: 'done',
      rewriteRounds: 0,
    },
    {
      id: 3,
      title: 'Eigen',
      summary: '',
      maxChars: 2500,
      text: 'Eigen partial',
      chars: 900,
      status: 'generating',
      rewriteRounds: 1,
    },
  ],
}

const card = (title: string) => screen.getByRole('region', { name: title })
const toggle = (title: string) => within(card(title)).getByRole('button', { name: /Collapse chapter|Expand chapter/ })

describe('ChapterStreamView', () => {
  it('shows the outline with every chapter title and one card per chapter with its text', () => {
    render(<ChapterStreamView chapterStream={state} active />)
    expect(screen.getByRole('heading', { name: 'Linear Algebra' })).toBeInTheDocument()
    const outline = screen.getByRole('list', { name: 'Outline' })
    expect(
      within(outline)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      expect.stringContaining('Vectors'),
      expect.stringContaining('Matrices'),
      expect.stringContaining('Eigen'),
    ])
    expect(within(card('Vectors')).getByText('Vectors have size')).toBeInTheDocument()
    expect(within(card('Matrices')).getByText('Matrices done')).toBeInTheDocument()
  })

  it('shows each chapter char count against its budget', () => {
    render(<ChapterStreamView chapterStream={state} active />)
    expect(within(card('Vectors')).getByText('1,234 / 3,000 chars')).toBeInTheDocument()
    expect(within(card('Matrices')).getByText('1,800 / 2,000 chars')).toBeInTheDocument()
  })

  it('collapses and expands one chapter card', () => {
    render(<ChapterStreamView chapterStream={state} active />)
    fireEvent.click(toggle('Matrices'))
    expect(within(card('Matrices')).queryByText('Matrices done')).not.toBeInTheDocument()
    expect(toggle('Matrices')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle('Matrices'))
    expect(within(card('Matrices')).getByText('Matrices done')).toBeInTheDocument()
  })

  it('focuses one chapter by collapsing every other card', () => {
    render(<ChapterStreamView chapterStream={state} active />)
    fireEvent.click(within(card('Matrices')).getByRole('button', { name: 'Focus on this chapter' }))
    expect(toggle('Matrices')).toHaveAttribute('aria-expanded', 'true')
    expect(toggle('Vectors')).toHaveAttribute('aria-expanded', 'false')
    expect(toggle('Eigen')).toHaveAttribute('aria-expanded', 'false')
    expect(within(card('Matrices')).getByText('Matrices done')).toBeInTheDocument()
  })

  it('shows a generating indicator only on collapsed cards that are still generating', () => {
    render(<ChapterStreamView chapterStream={state} active />)
    fireEvent.click(within(card('Matrices')).getByRole('button', { name: 'Focus on this chapter' }))
    expect(within(card('Vectors')).getByRole('status', { name: 'Generating…' })).toBeInTheDocument()
    expect(within(card('Eigen')).getByRole('status', { name: 'Generating…' })).toBeInTheDocument()
    fireEvent.click(within(card('Vectors')).getByRole('button', { name: 'Focus on this chapter' }))
    expect(within(card('Matrices')).queryByRole('status', { name: 'Generating…' })).not.toBeInTheDocument()
    expect(within(card('Matrices')).getByText('1,800 / 2,000 chars')).toBeInTheDocument()
  })

  it('shows the post-chapter stage line', () => {
    render(<ChapterStreamView chapterStream={{ ...state, stage: 'merge' }} active />)
    expect(screen.getByText('Merging chapters…')).toBeInTheDocument()
  })

  it('stops every generating cue once the stream is no longer active, keeping partial drafts', () => {
    const { container } = render(<ChapterStreamView chapterStream={{ ...state, stage: 'merge' }} active={false} />)
    expect(within(card('Vectors')).getByText('Vectors have size')).toBeInTheDocument()
    fireEvent.click(toggle('Vectors'))
    expect(within(card('Vectors')).queryByRole('status', { name: 'Generating…' })).not.toBeInTheDocument()
    expect(container.querySelector('.chapter-stream-caret')).toBeNull()
    expect(screen.queryByText('Merging chapters…')).not.toBeInTheDocument()
  })

  it('turns the outline into the editor while a generation waits for review, without chapter cards', () => {
    const onSubmit = vi.fn()
    const outline = {
      lecture_title: 'Linear Algebra',
      summary: '',
      glossary: [],
      chapters: [
        {
          id: 1,
          title: 'Vectors',
          summary: '',
          slide_keys: ['a_001'],
          context_keys: [],
          time_range: null,
          max_chars: 3000,
          refers_to: [],
        },
      ],
      skipped_keys: [],
    }
    render(<ChapterStreamView review={{ outline, onSubmit }} />)

    expect(screen.queryByRole('region', { name: 'Vectors' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'Vectors and norms' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))
    expect(onSubmit).toHaveBeenCalledWith({
      ...outline,
      chapters: [{ ...outline.chapters[0], title: 'Vectors and norms' }],
    })
  })
})
