import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatScopeSelector } from './ChatScopeSelector'
import type { ChatSourceScope, Course, HtmlNoteItem } from '../../services/api'

const api = vi.hoisted(() => ({
  listCourses: vi.fn(),
  listHtmlNotes: vi.fn(),
}))

vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
}))

const courses: Course[] = [
  {
    id: 'course-1',
    name: 'Biology',
    sort_order: 0,
    prerequisite_ids: [],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
]

const notes: HtmlNoteItem[] = [
  {
    task_id: 'note-1',
    file_name: 'cells.md',
    display_name: 'Cell Biology',
    mtime: 1,
    size: 10,
    course_id: 'course-1',
  },
  { task_id: 'note-2', file_name: 'genetics.md', mtime: 2, size: 20 },
]

function Harness({
  initial,
  onChange,
  disabled = false,
}: {
  initial?: ChatSourceScope
  onChange?: (scope: ChatSourceScope, options?: { pruned?: boolean }) => void
  disabled?: boolean
}): JSX.Element {
  const [scope, setScope] = useState<ChatSourceScope>(initial ?? { note_ids: [], course_ids: [] })
  return (
    <ChatScopeSelector
      scope={scope}
      disabled={disabled}
      onChange={(next, options) => {
        setScope(next)
        onChange?.(next, options)
      }}
    />
  )
}

describe('ChatScopeSelector', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.listCourses.mockResolvedValue(courses)
    api.listHtmlNotes.mockResolvedValue(notes)
  })

  it('shows the count, names the selected sources for the trigger, and keeps headings', async () => {
    api.listHtmlNotes.mockResolvedValue([{ ...notes[0], display_name: 'note', heading: 'Cell structure' }])
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness onChange={onChange} />)
    await user.click(screen.getByRole('button', { name: 'Sources' }))
    await user.click(await screen.findByRole('checkbox', { name: 'Cell structure Biology' }))
    expect(onChange).toHaveBeenCalledWith({ note_ids: ['note-1'], course_ids: [] }, undefined)
    const trigger = screen.getByRole('button', { name: 'Sources: Cell structure' })
    expect(trigger).toHaveTextContent('Sources 1')
    expect(screen.getByRole('button', { name: 'Remove Cell structure' })).toBeVisible()
  })

  it('opens from the keyboard, toggles courses and notes with Space and Enter, and removes a source in the popover', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)

    expect(api.listCourses).not.toHaveBeenCalled()
    const trigger = screen.getByRole('button', { name: 'Sources' })
    trigger.focus()
    await user.keyboard('{Enter}')

    const dialog = await screen.findByRole('dialog', { name: 'Chat sources' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
    expect(dialog.closest('div.fixed')?.parentElement).toBe(document.body)
    expect(within(dialog).getByRole('region', { name: 'Chat sources' })).toBeInTheDocument()

    const courseCheckbox = await within(dialog).findByRole('checkbox', { name: 'Biology' })
    const cellNoteCheckbox = within(dialog).getByRole('checkbox', { name: /Cell Biology/ })
    const geneticsNoteCheckbox = within(dialog).getByRole('checkbox', { name: 'genetics.md' })

    courseCheckbox.focus()
    await user.keyboard(' ')
    expect(courseCheckbox).toBeChecked()
    expect(onChange).toHaveBeenLastCalledWith({ note_ids: [], course_ids: ['course-1'] }, undefined)

    cellNoteCheckbox.focus()
    await user.keyboard('{Enter}')
    expect(cellNoteCheckbox).toBeChecked()
    expect(onChange).toHaveBeenLastCalledWith({ note_ids: ['note-1'], course_ids: ['course-1'] }, undefined)

    geneticsNoteCheckbox.focus()
    await user.keyboard(' ')
    expect(geneticsNoteCheckbox).toBeChecked()
    expect(onChange).toHaveBeenLastCalledWith(
      { note_ids: ['note-1', 'note-2'], course_ids: ['course-1'] },
      undefined,
    )

    const tags = within(dialog).getByRole('list', { name: 'Selected sources' })
    expect(within(tags).getAllByRole('listitem')).toHaveLength(3)
    expect(within(tags).getByText('Biology')).toBeInTheDocument()
    expect(within(tags).getByText('Cell Biology')).toBeInTheDocument()
    expect(within(tags).getByText('genetics.md')).toBeInTheDocument()
    expect(trigger).toHaveTextContent('Sources 3')
    expect(trigger).toHaveAccessibleName('Sources: Biology, Cell Biology, genetics.md')

    await user.click(screen.getByRole('button', { name: 'Remove Cell Biology' }))
    expect(onChange).toHaveBeenLastCalledWith({ note_ids: ['note-2'], course_ids: ['course-1'] }, undefined)
    expect(within(tags).queryByText('Cell Biology')).not.toBeInTheDocument()
    expect(trigger).toHaveTextContent('Sources 2')
    expect(trigger).toHaveAccessibleName('Sources: Biology, genetics.md')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Chat sources' })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('keeps catalog ids as labels until the catalog resolves for a restored scope', async () => {
    let resolveCourses: (value: Course[]) => void = () => undefined
    let resolveNotes: (value: HtmlNoteItem[]) => void = () => undefined
    api.listCourses.mockImplementationOnce(
      () =>
        new Promise<Course[]>((resolve) => {
          resolveCourses = resolve
        }),
    )
    api.listHtmlNotes.mockImplementationOnce(
      () =>
        new Promise<HtmlNoteItem[]>((resolve) => {
          resolveNotes = resolve
        }),
    )

    render(<Harness initial={{ note_ids: ['note-2'], course_ids: ['course-1'] }} />)

    expect(screen.getByRole('button', { name: 'Sources: course-1, note-2' })).toHaveTextContent('Sources 2')
    expect(api.listCourses).toHaveBeenCalled()
    expect(api.listHtmlNotes).toHaveBeenCalled()

    await act(async () => {
      resolveCourses(courses)
      resolveNotes(notes)
    })
    expect(await screen.findByRole('button', { name: 'Sources: Biology, genetics.md' })).toBeInTheDocument()
  })

  it('filters restored ids missing from the catalog, announces them and saves the filtered scope once', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(
      <Harness
        initial={{
          note_ids: ['note-2', 'note-gone'],
          course_ids: ['course-1', 'course-gone'],
        }}
        onChange={onChange}
      />,
    )

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    expect(onChange).toHaveBeenLastCalledWith({ note_ids: ['note-2'], course_ids: ['course-1'] }, { pruned: true })

    await user.click(screen.getByRole('button', { name: 'Sources: Biology, genetics.md' }))
    const dialog = await screen.findByRole('dialog', { name: 'Chat sources' })
    expect(within(dialog).getByTestId('unavailable-sources')).toHaveTextContent('2 sources are no longer available')
    expect(within(dialog).getByRole('checkbox', { name: /genetics.md/ })).toBeInTheDocument()
    expect(within(dialog).getByRole('checkbox', { name: 'Biology' })).toBeInTheDocument()
    expect(within(dialog).queryByText('note-gone')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('course-gone')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sources: Biology, genetics.md' })).toHaveTextContent('Sources 2')
  })

  it('prunes the same unavailable scope again after the filtered scope was applied', async () => {
    const onChange = vi.fn()
    const missingScope = { note_ids: ['note-2', 'note-gone'], course_ids: ['course-1', 'course-gone'] }
    const filteredScope = { note_ids: ['note-2'], course_ids: ['course-1'] }
    const { rerender } = render(<ChatScopeSelector scope={missingScope} onChange={onChange} />)

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    rerender(<ChatScopeSelector scope={filteredScope} onChange={onChange} />)
    expect(onChange).toHaveBeenCalledTimes(1)

    rerender(<ChatScopeSelector scope={missingScope} onChange={onChange} />)
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(2))
    expect(onChange).toHaveBeenLastCalledWith(filteredScope, { pruned: true })
    rerender(<ChatScopeSelector scope={filteredScope} onChange={onChange} />)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('clears the unavailable notice once the scope changes', async () => {
    const onChange = vi.fn()
    const missingScope = { note_ids: ['note-2', 'note-gone'], course_ids: ['course-1', 'course-gone'] }
    const { rerender } = render(<ChatScopeSelector scope={missingScope} onChange={onChange} />)
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))

    rerender(<ChatScopeSelector scope={{ note_ids: ['note-1'], course_ids: [] }} onChange={onChange} />)
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
  })

  it('refreshes the catalog before pruning a note created after the first catalog load', async () => {
    const onChange = vi.fn()
    const createdNote: HtmlNoteItem = {
      task_id: 'note-new',
      file_name: 'new.md',
      display_name: 'New Note',
      mtime: 3,
      size: 30,
    }
    api.listHtmlNotes.mockResolvedValueOnce(notes).mockResolvedValue([...notes, createdNote])

    render(
      <ChatScopeSelector
        scope={{ note_ids: ['note-new'], course_ids: [] }}
        onChange={onChange}
      />,
    )

    expect(await screen.findByRole('button', { name: 'Sources: New Note' })).toBeInTheDocument()
    expect(api.listHtmlNotes).toHaveBeenCalledTimes(2)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows a loading state while the opened catalog loads', async () => {
    let resolveCourses: (value: Course[]) => void = () => undefined
    let resolveNotes: (value: HtmlNoteItem[]) => void = () => undefined
    api.listCourses.mockImplementationOnce(
      () =>
        new Promise<Course[]>((resolve) => {
          resolveCourses = resolve
        }),
    )
    api.listHtmlNotes.mockImplementationOnce(
      () =>
        new Promise<HtmlNoteItem[]>((resolve) => {
          resolveNotes = resolve
        }),
    )
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'Sources' }))
    expect(screen.getByText('Loading...')).toBeInTheDocument()

    await act(async () => {
      resolveCourses(courses)
      resolveNotes(notes)
    })
    expect(await screen.findByRole('checkbox', { name: 'Biology' })).toBeInTheDocument()
  })

  it('reports a catalog failure and retries', async () => {
    api.listCourses.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(courses)
    api.listHtmlNotes.mockResolvedValue(notes)
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'Sources' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText('Could not load sources. offline')).toBeVisible()

    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('checkbox', { name: 'Biology' })).toBeInTheDocument()
  })

  it('ignores a catalog response that arrives after unmount', async () => {
    let resolveCourses: (value: Course[]) => void = () => undefined
    let resolveNotes: (value: HtmlNoteItem[]) => void = () => undefined
    api.listCourses.mockImplementationOnce(
      () =>
        new Promise<Course[]>((resolve) => {
          resolveCourses = resolve
        }),
    )
    api.listHtmlNotes.mockImplementationOnce(
      () =>
        new Promise<HtmlNoteItem[]>((resolve) => {
          resolveNotes = resolve
        }),
    )
    const user = userEvent.setup()
    const { unmount } = render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'Sources' }))
    unmount()
    await act(async () => {
      resolveCourses(courses)
      resolveNotes(notes)
    })
    expect(screen.queryByRole('dialog', { name: 'Chat sources' })).not.toBeInTheDocument()
  })

  it('shows the remaining allowance and stops at the note and course limits', async () => {
    const manyCourses: Course[] = Array.from({ length: 11 }, (_, index) => ({
      ...courses[0],
      id: `course-${index + 1}`,
      name: `Course ${index + 1}`,
    }))
    const manyNotes: HtmlNoteItem[] = Array.from({ length: 51 }, (_, index) => ({
      task_id: `note-${index + 1}`,
      file_name: `note-${index + 1}.md`,
      mtime: index,
      size: 10,
    }))
    api.listCourses.mockResolvedValue(manyCourses)
    api.listHtmlNotes.mockResolvedValue(manyNotes)
    const user = userEvent.setup()
    render(
      <Harness
        initial={{
          course_ids: manyCourses.slice(0, 10).map((course) => course.id),
          note_ids: manyNotes.slice(0, 50).map((note) => note.task_id),
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^Sources: / }))
    const dialog = await screen.findByRole('dialog', { name: 'Chat sources' })
    expect(within(dialog).getByText('0/10 remaining')).toBeInTheDocument()
    expect(within(dialog).getByText('0/50 remaining')).toBeInTheDocument()
    expect(await within(dialog).findByRole('checkbox', { name: 'Course 11' })).toBeDisabled()
    expect(within(dialog).getByRole('checkbox', { name: 'note-51.md' })).toBeDisabled()

    await user.keyboard('{Escape}')
  })

  it('disables every option while sending', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <ChatScopeSelector scope={{ note_ids: [], course_ids: [] }} onChange={vi.fn()} disabled={false} />,
    )
    await user.click(screen.getByRole('button', { name: 'Sources' }))
    const dialog = await screen.findByRole('dialog', { name: 'Chat sources' })
    const courseCheckbox = await within(dialog).findByRole('checkbox', { name: 'Biology' })
    expect(courseCheckbox).toBeEnabled()

    rerender(<ChatScopeSelector scope={{ note_ids: [], course_ids: [] }} onChange={vi.fn()} disabled />)
    expect(within(dialog).getByRole('checkbox', { name: 'Biology' })).toBeDisabled()
    expect(within(dialog).getByRole('checkbox', { name: /Cell Biology/ })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Done' })).toBeDisabled()
  })
})
