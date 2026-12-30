/**
 * Comprehensive tests for Sidebar component with generating notes support.
 */
import { render, screen, fireEvent, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { translateWithKeyLabels } from '@/test/localeI18n'
import { DeleteConfirmDialog } from './DeleteConfirmDialog'
import { Sidebar } from './Sidebar'
import { Note, GeneratingNote } from '../types'

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const text = translateWithKeyLabels(key, params)
      if (params && typeof text === 'string') {
        return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ''))
      }
      return text
    },
    i18n: { resolvedLanguage: 'en', language: 'en', changeLanguage: vi.fn() },
  }),
}))
vi.mock('./NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }),
}))

// Mock react-router-dom
vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}))

// Mock AuthContext
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { username: 'testuser' },
    logout: vi.fn(),
  }),
}))

// Mock TokenContext
vi.mock('../contexts/TokenContext', () => ({
  useToken: () => ({
    balance: 1000,
  }),
}))

// Mock lucide-react icons
vi.mock('lucide-react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('lucide-react')>()),
  Trash2: () => <div data-testid="trash-icon" />,
}))

describe('Sidebar - Generating Notes', () => {
  const mockNotes: Note[] = [
    {
      id: 'note-1',
      title: 'Existing Note 1',
      htmlContent: '',
      createdAt: new Date(),
    },
    {
      id: 'note-2',
      title: 'Existing Note 2',
      htmlContent: '',
      createdAt: new Date(),
    },
  ]

  const defaultProps = {
    selectedNoteId: null as string | null,
    onSelectNote: vi.fn(),
    onNewNote: vi.fn(),
    notes: mockNotes,
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('offers retry after a list failure and keeps any existing notes visible', () => {
    const onRefresh = vi.fn()
    const notesError = new Error('Document storage is temporarily unavailable')
    const props = { ...defaultProps, notesError, onRefresh }
    const { rerender } = render(<Sidebar {...props} notes={[]} />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Your notes could not be loaded. Document storage is temporarily unavailable. Try again in a moment.')
    expect(screen.queryByText(/No notes yet/)).not.toBeInTheDocument()
    fireEvent.click(within(alert).getByText('Retry'))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    rerender(<Sidebar {...props} loadingNotes />)
    expect(within(screen.getByRole('alert')).getByText('Retry')).toBeDisabled()
    expect(screen.getByText(mockNotes[0].title)).toBeVisible()
  })

  it('says the notes are loading and shows a count only once the list is known', () => {
    const { rerender } = render(<Sidebar {...defaultProps} notes={[]} loadingNotes />)
    expect(screen.getByText('Loading notes…')).toBeVisible()
    expect(screen.queryByText('0')).not.toBeInTheDocument()

    rerender(<Sidebar {...defaultProps} notes={[]} notesError={new Error('offline')} />)
    expect(screen.queryByText('Loading notes…')).not.toBeInTheDocument()
    expect(screen.queryByText('0')).not.toBeInTheDocument()

    rerender(<Sidebar {...defaultProps} notes={[]} />)
    expect(screen.getAllByText('0')[0]).toBeVisible()
  })

  it('waits for the note list before showing folder counts and drop prompts, then keeps known notes on refresh', () => {
    const folder = {
      id: 'f1', name: 'Week', sort_order: 0, is_collapsed: false, course_id: null, created_at: '', updated_at: '',
    }
    const props = { ...defaultProps, folders: [folder], notes: [] }
    const { rerender } = render(<Sidebar {...props} loadingNotes />)
    expect(screen.queryByText('Week')).not.toBeInTheDocument()
    expect(screen.queryByText('0')).not.toBeInTheDocument()
    expect(screen.queryByText('Drop notes here')).not.toBeInTheDocument()
    expect(screen.getByText('Loading notes…')).toBeVisible()

    rerender(<Sidebar {...props} notesError={new Error('offline')} />)
    expect(screen.getByRole('alert')).toBeVisible()
    expect(screen.queryByText('0')).not.toBeInTheDocument()
    expect(screen.queryByText('Drop notes here')).not.toBeInTheDocument()

    rerender(<Sidebar {...props} />)
    expect(screen.getByRole('button', { name: 'Week 0' })).toBeVisible()
    expect(screen.getByText('Drop notes here')).toBeVisible()

    const notes = [{ ...mockNotes[0], folderId: folder.id }, mockNotes[1]]
    rerender(<Sidebar {...props} notes={notes} />)
    rerender(<Sidebar {...props} notes={notes} loadingNotes />)
    expect(screen.getAllByText('2')[0]).toBeVisible()
    expect(screen.getByRole('button', { name: 'Week 1' })).toBeVisible()
    expect(screen.getByText(mockNotes[0].title)).toBeVisible()
    expect(screen.queryByText('Loading notes…')).not.toBeInTheDocument()
  })

  describe('Generating Notes Section Visibility', () => {
    it('does not show generating section when no generating notes', () => {
      render(<Sidebar {...defaultProps} generatingNotes={[]} />)

      // Generating section should not be visible
      expect(screen.queryByText(/Unfinished Tasks/)).not.toBeInTheDocument()
    })

    it('marks a default note by its displayed heading and an unfinished task by its own title', () => {
      const task: GeneratingNote = {
        id: 'gen', taskId: 'task', taskFolder: 'folder', title: '한국어 강의',
        content: '', createdAt: new Date(), status: 'generating',
      }
      const note = { ...mockNotes[0], title: 'note', heading: '日本語のノート' }
      render(<Sidebar {...defaultProps} notes={[note]} generatingNotes={[task]} />)

      expect(screen.getByText(note.heading)).toHaveAttribute('lang', 'ja')
      expect(screen.getByText(task.title)).toHaveAttribute('lang', 'ko')
    })

    it('collapses 31 recovered failures and lets the user open and delete them', async () => {
      const user = userEvent.setup()
      const tasks = Array.from({ length: 31 }, (_, i): GeneratingNote => ({
        id: `gen-${i}`, taskId: `task-${i}`, taskFolder: `folder-${i}`,
        title: `Lecture ${i}`, content: '', createdAt: new Date(),
        status: 'error', recovery: 'history', errorMessage: 'Task timed out',
      }))
      const onSelectGeneratingNote = vi.fn()
      const onDeleteGeneratingNote = vi.fn()
      render(<Sidebar {...defaultProps} generatingNotes={tasks}
        onSelectGeneratingNote={onSelectGeneratingNote} onDeleteGeneratingNote={onDeleteGeneratingNote} />)

      const toggle = screen.getByRole('button', { name: 'Unfinished Tasks (31)', expanded: false })
      expect(screen.queryByText('Lecture 30')).not.toBeInTheDocument()
      expect(toggle).not.toHaveAttribute('data-tooltip')
      toggle.focus()
      await user.keyboard('{Enter}')
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      const list = document.getElementById(toggle.getAttribute('aria-controls') ?? '')
      if (!list) throw new Error('Missing controlled task list')
      expect(within(list).getAllByText('Service timed out')).toHaveLength(31)
      await user.click(within(list).getByText('Lecture 30'))
      expect(onSelectGeneratingNote).toHaveBeenCalledWith('gen-30')
      await user.click(within(list).getByRole('button', { name: 'Delete Note: Lecture 30' }))
      expect(onDeleteGeneratingNote).toHaveBeenCalledWith('gen-30', 'Lecture 30')
      expect(onSelectGeneratingNote).toHaveBeenCalledTimes(1)
      await user.click(toggle)
      expect(screen.queryByText('Lecture 30')).not.toBeInTheDocument()
    })

    it('automatically hides section when all notes finish generating', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-gen-1',
          taskFolder: 'folder-1',
          title: 'Test',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [
            {
              name: 'note',
              label: 'Note Generation',
              status: 'processing',
              progress: 100,
            },
          ],
        },
      ]

      const { rerender } = render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} />)
      expect(screen.getByText('Test')).toBeVisible()
      rerender(<Sidebar {...defaultProps} generatingNotes={[]} />)
      expect(screen.queryByText('Test')).not.toBeInTheDocument()
    })
  })

  describe('Generating Note Display', () => {
    it('displays generating note title', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-gen-1',
          taskFolder: 'folder-1',
          title: 'Lecture Video Processing',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [
            {
              name: 'slides',
              label: 'Slides Processing',
              status: 'processing',
              progress: 30,
            },
          ],
        },
      ]

      render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} />)

      expect(screen.getByText('Lecture Video Processing')).toBeInTheDocument()
    })

    it('displays multiple generating notes', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Note 1',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'slides', label: 'Slides', status: 'processing', progress: 25 }],
        },
        {
          id: 'gen-2',
          taskId: 'task-2',
          taskFolder: 'folder-2',
          title: 'Note 2',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'recording', label: 'Recording', status: 'processing', progress: 50 }],
        },
        {
          id: 'gen-3',
          taskId: 'task-3',
          taskFolder: 'folder-3',
          title: 'Note 3',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 75 }],
        },
      ]

      render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} />)

      expect(screen.getByText('Note 1')).toBeInTheDocument()
      expect(screen.getByText('Note 2')).toBeInTheDocument()
      expect(screen.getByText('Note 3')).toBeInTheDocument()
    })

    it('truncates long generating note titles', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'This is a very long note title that should be truncated in the UI',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      const { container } = render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} />)

      // Find element with truncate class
      const titleElement = container.querySelector('.truncate')
      expect(titleElement).toBeInTheDocument()
    })
  })

  describe('Generating Note Failure Messages', () => {
    const failedNote = (overrides: Partial<GeneratingNote> = {}): GeneratingNote => ({
      id: 'gen-1',
      taskId: 'task-1',
      taskFolder: 'folder-1',
      title: 'Enrich Note',
      content: '',
      status: 'error',
      errorMessage: 'Task timed out',
      createdAt: new Date(),
      stages: [{ name: 'note', label: 'Enrich note', status: 'error', progress: 0 }],
      ...overrides,
    })

    it.each(['error', 'partial_failure'] as const)('keeps a running task visible when it ends in %s', async (status) => {
      const history = failedNote({ id: 'old', title: 'Old', recovery: 'history' })
      const active = failedNote({ title: 'Lecture', recovery: 'session', status: 'generating' })
      const onSelectGeneratingNote = vi.fn()
      const onDeleteGeneratingNote = vi.fn()
      const props = { ...defaultProps, onSelectGeneratingNote, onDeleteGeneratingNote }
      const { rerender } = render(<Sidebar {...props} generatingNotes={[history, active]} />)
      expect(screen.getByRole('progressbar', { name: 'Lecture' })).toBeVisible()
      rerender(<Sidebar {...props} generatingNotes={[history, { ...active, status }]} />)
      expect(screen.getByRole('button', { name: 'Unfinished Tasks (1)', expanded: false })).toBeVisible()
      expect(screen.queryByText('Old')).not.toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Lecture Service timed out' }))
      expect(onSelectGeneratingNote).toHaveBeenCalledWith(active.id)
      await userEvent.click(screen.getByRole('button', { name: 'Delete Note: Lecture' }))
      expect(onDeleteGeneratingNote).toHaveBeenCalledWith(active.id, 'Lecture')
    })

    it('keeps active, recent and selected tasks visible and counts only collapsed tasks', () => {
      const tasks = [
        failedNote({ id: 'active', title: 'Active', recovery: 'session', status: 'generating',
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }] }),
        failedNote({ id: 'recent', title: 'Recent', errorMessage: 'Not authenticated' }),
        failedNote({ id: 'partial', title: 'Partial', status: 'partial_failure' }),
        failedNote({ id: 'new', title: 'New task', status: 'pending' }),
        failedNote({ id: 'review', title: 'Review', status: 'awaiting_review', recovery: 'history' }),
        failedNote({ id: 'done', title: 'Done', status: 'completed', recovery: 'history' }),
        failedNote({ id: 'selected', title: 'Selected', recovery: 'history' }),
        failedNote({ id: 'old', title: 'Old', recovery: 'history', status: 'pending' }),
      ]
      render(<Sidebar {...defaultProps} generatingNotes={tasks} selectedGeneratingNoteId="selected" />)
      expect(screen.getByRole('progressbar', { name: 'Active' })).toHaveAttribute('aria-valuenow', '50')
      expect(screen.getByText('Not authenticated. Sign in again.')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Partial Service timed out' })).toBeVisible()
      expect(screen.getByText('Awaiting note')).toBeVisible()
      expect(screen.getByText('Waiting for your outline review')).toBeVisible()
      expect(screen.getByText('Completed')).toBeVisible()
      expect(screen.getByRole('button', { name: /Selected/, current: true })).toBeVisible()
      expect(screen.queryByText('Old')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Unfinished Tasks (1)', expanded: false })).toBeVisible()
    })

    it('shows the reason and retry step in full on a failed enrichment recording', () => {
      render(<Sidebar {...defaultProps} generatingNotes={[failedNote({
        enrichment: true,
        stages: [{ name: 'recording', label: 'Recording', status: 'error', progress: 0 }],
      })]} />)

      const message = screen.getByText(
        'Service timed out. Return to the original note and choose More actions → Enrich with recording on the toolbar to try again.',
      )
      expect(message).toHaveClass('break-words')
      expect(message).not.toHaveClass('line-clamp-2')
      expect(message).not.toHaveAttribute('title')
    })

    it('shows the plain reason on a failed enrichment note the card retries', () => {
      render(<Sidebar {...defaultProps} generatingNotes={[failedNote({ enrichment: true })]} />)

      const message = screen.getByText('Service timed out')
      expect(message).toHaveClass('break-words')
      expect(message).not.toHaveTextContent('Return to the original note')
      expect(message).not.toHaveAttribute('title')
    })

    it('keeps the plain reason clamped with a title on a regular card', () => {
      render(<Sidebar {...defaultProps} generatingNotes={[failedNote()]} />)

      const message = screen.getByText('Service timed out')
      expect(message).not.toHaveTextContent('Return to the original note')
      expect(message).toHaveClass('line-clamp-2')
      expect(message).not.toHaveClass('break-words')
      expect(message).toHaveAttribute('title', 'Service timed out')
    })
  })

  describe('Generating Note Stage Display', () => {
    it('shows progress bar for active stage', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'slides', label: 'Slides Processing', status: 'processing', progress: 30 }],
        },
      ]

      const { container } = render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} />)

      // Progress bar should be rendered with the correct width
      const progressBar = container.querySelector('[style*="width: 30%"]')
      expect(progressBar).toBeInTheDocument()
    })

    it('shows progress bar for recording stage', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [
            {
              name: 'recording',
              label: 'Recording Processing',
              status: 'processing',
              progress: 50,
            },
          ],
        },
      ]

      const { container } = render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} />)

      const progressBar = container.querySelector('[style*="width: 50%"]')
      expect(progressBar).toBeInTheDocument()
    })

    it('shows progress bar for note stage', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note Generation', status: 'processing', progress: 75 }],
        },
      ]

      const { container } = render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} />)

      const progressBar = container.querySelector('[style*="width: 75%"]')
      expect(progressBar).toBeInTheDocument()
    })
  })

  describe('Generating Note Selection', () => {
    it('allows selecting a generating note', () => {
      const onSelectGeneratingNote = vi.fn()
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test Note',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      render(
        <Sidebar {...defaultProps} generatingNotes={generatingNotes} onSelectGeneratingNote={onSelectGeneratingNote} />,
      )

      const noteElement = screen.getByText('Test Note')
      fireEvent.click(noteElement)

      expect(onSelectGeneratingNote).toHaveBeenCalledWith('gen-1')
    })

    it('highlights selected generating note', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Selected',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
        {
          id: 'gen-2',
          taskId: 'task-2',
          taskFolder: 'folder-2',
          title: 'Not Selected',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      const { container } = render(
        <Sidebar {...defaultProps} generatingNotes={generatingNotes} selectedGeneratingNoteId="gen-1" />,
      )

      // Selected note should have bg-foreground/10 class - look for it in the container
      const selectedElements = container.querySelectorAll('.bg-foreground\\/10')
      // Find the one that contains "Selected" text
      const selectedNote = Array.from(selectedElements).find((el) => el.textContent?.includes('Selected'))
      expect(selectedNote).toBeTruthy()
    })

    it('deselects regular note when selecting generating note', () => {
      const onSelectGeneratingNote = vi.fn()
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test Gen Note',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      render(
        <Sidebar
          {...defaultProps}
          selectedNoteId="note-1"
          generatingNotes={generatingNotes}
          onSelectGeneratingNote={onSelectGeneratingNote}
        />,
      )

      fireEvent.click(screen.getByText('Test Gen Note'))

      // Should call onSelectGeneratingNote
      expect(onSelectGeneratingNote).toHaveBeenCalled()
    })
  })

  describe('Generating Note Row Hit Area', () => {
    it('stretches the selection button across the row padding and keeps delete above it', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test Note',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} onDeleteGeneratingNote={vi.fn()} />)

      const select = screen.getByText('Test Note').closest('button') as HTMLButtonElement
      expect(select.closest('.group')).toHaveClass('relative')
      expect(select).toHaveClass('after:absolute', 'after:inset-0')
      expect(select).not.toHaveClass('relative')
      expect(screen.getByRole('button', { name: 'Delete Note: Test Note' })).toHaveClass('relative', 'z-10')
    })
  })

  describe('Generating Note Progress', () => {
    it('displays progress bar when stages are provided', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [
            {
              name: 'note',
              label: 'Note Generation',
              status: 'processing',
              progress: 65,
            },
          ],
        },
      ]

      const { container } = render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} />)

      // Progress shown as CSS bar width, not text
      const progressBar = container.querySelector('[style*="width: 65%"]')
      expect(progressBar).toBeInTheDocument()
    })

    it('updates progress dynamically', () => {
      const makeNote = (progress: number, label: string): GeneratingNote[] => [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [
            {
              name: 'slides',
              label,
              status: 'processing',
              progress,
            },
          ],
        },
      ]

      const { container, rerender } = render(
        <Sidebar {...defaultProps} generatingNotes={makeNote(25, 'Slides Processing')} />,
      )

      expect(container.querySelector('[style*="width: 25%"]')).toBeInTheDocument()

      // Update progress
      rerender(<Sidebar {...defaultProps} generatingNotes={makeNote(75, 'Note Generation')} />)

      expect(container.querySelector('[style*="width: 75%"]')).toBeInTheDocument()
    })
  })

  describe('Generating Note Deletion', () => {
    it('shows delete button', () => {
      const onDeleteGeneratingNote = vi.fn()
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      const { container } = render(
        <Sidebar {...defaultProps} generatingNotes={generatingNotes} onDeleteGeneratingNote={onDeleteGeneratingNote} />,
      )

      // Delete button should be present (visible on hover via CSS)
      const deleteButton = container.querySelector('[data-testid="trash-icon"]')
      expect(deleteButton).toBeInTheDocument()
    })

    it('calls onDeleteGeneratingNote when delete clicked', () => {
      const onDeleteGeneratingNote = vi.fn()
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test Note',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      const { container } = render(
        <Sidebar {...defaultProps} generatingNotes={generatingNotes} onDeleteGeneratingNote={onDeleteGeneratingNote} />,
      )

      const deleteButton = container.querySelector('[data-testid="trash-icon"]')?.parentElement
      if (deleteButton) {
        fireEvent.click(deleteButton)
      }

      expect(onDeleteGeneratingNote).toHaveBeenCalledWith('gen-1', 'Test Note')
    })

    it('does not propagate click to select when deleting', () => {
      const onSelectGeneratingNote = vi.fn()
      const onDeleteGeneratingNote = vi.fn()
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      const { container } = render(
        <Sidebar
          {...defaultProps}
          generatingNotes={generatingNotes}
          onSelectGeneratingNote={onSelectGeneratingNote}
          onDeleteGeneratingNote={onDeleteGeneratingNote}
        />,
      )

      const deleteButton = container.querySelector('[data-testid="trash-icon"]')?.parentElement
      if (deleteButton) {
        fireEvent.click(deleteButton)
      }

      // Should not call onSelectGeneratingNote
      expect(onSelectGeneratingNote).not.toHaveBeenCalled()
      expect(onDeleteGeneratingNote).toHaveBeenCalled()
    })
  })

  describe('Integration with Regular Notes', () => {
    it('displays both generating and regular notes', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test Generating Note',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      render(<Sidebar {...defaultProps} generatingNotes={generatingNotes} />)

      // Both types should be visible
      expect(screen.getByText('Test Generating Note')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Unfinished Tasks/ })).not.toBeInTheDocument()
      expect(screen.getByText('Existing Note 1')).toBeInTheDocument()
      expect(screen.getByText('Existing Note 2')).toBeInTheDocument()
    })

    it('maintains separate selection states', () => {
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Gen Note',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]

      render(
        <Sidebar
          {...defaultProps}
          selectedNoteId="note-1"
          selectedGeneratingNoteId={null}
          generatingNotes={generatingNotes}
        />,
      )

      // Regular note should be selected
      const regularNote = screen.getByText('Existing Note 1').closest('div')
      expect(regularNote).toHaveClass('bg-foreground/10')

      // Generating note should not be selected
      const genNote = screen.getByText('Gen Note')
      const genNoteWrapper = genNote.closest('div')
      expect(genNoteWrapper).not.toHaveClass('bg-foreground/10')
    })
  })

  describe('Keyboard selection', () => {
    it('selects a note with Enter from the keyboard', async () => {
      const user = userEvent.setup()
      const onSelectNote = vi.fn()
      render(<Sidebar {...defaultProps} onSelectNote={onSelectNote} />)
      const row = screen.getByRole('button', { name: 'Existing Note 1' })
      row.focus()
      await user.keyboard('{Enter}')
      expect(onSelectNote).toHaveBeenCalledWith('note-1')
    })

    it('selects an awaiting-review note when its status text is clicked', async () => {
      const user = userEvent.setup()
      const onSelectGeneratingNote = vi.fn()
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-2',
          taskId: 'task-2',
          taskFolder: 'folder-1',
          title: 'Outline Note',
          content: '',
          status: 'awaiting_review',
          createdAt: new Date(),
          stages: [{ name: 'outline', label: 'Outline', status: 'completed', progress: 100 }],
        },
      ]
      render(
        <Sidebar {...defaultProps} generatingNotes={generatingNotes} onSelectGeneratingNote={onSelectGeneratingNote} />,
      )
      await user.click(screen.getByText('Waiting for your outline review'))
      expect(onSelectGeneratingNote).toHaveBeenCalledWith('gen-2')
    })

    it('selects an unfinished note with Enter from the keyboard', async () => {
      const user = userEvent.setup()
      const onSelectGeneratingNote = vi.fn()
      const generatingNotes: GeneratingNote[] = [
        {
          id: 'gen-1',
          taskId: 'task-1',
          taskFolder: 'folder-1',
          title: 'Test Note',
          content: '',
          status: 'generating',
          createdAt: new Date(),
          stages: [{ name: 'note', label: 'Note', status: 'processing', progress: 50 }],
        },
      ]
      render(
        <Sidebar {...defaultProps} generatingNotes={generatingNotes} onSelectGeneratingNote={onSelectGeneratingNote} />,
      )
      const row = screen.getByRole('button', { name: 'Test Note' })
      row.focus()
      await user.keyboard('{Enter}')
      expect(onSelectGeneratingNote).toHaveBeenCalledWith('gen-1')
    })
  })

  describe('Rename Note', () => {
    async function openRename() {
      await userEvent.click(screen.getByRole('button', { name: 'More actions for Existing Note 1' }))
      await userEvent.click(screen.getByRole('menuitem', { name: 'Rename Note: Existing Note 1' }))
      return screen.getByRole('textbox')
    }

    it('omits rename when the note cannot be renamed', async () => {
      render(<Sidebar {...defaultProps} onDeleteNote={vi.fn()} />)
      await userEvent.click(screen.getByRole('button', { name: 'More actions for Existing Note 1' }))
      expect(screen.queryByRole('menuitem', { name: /Rename/ })).not.toBeInTheDocument()
    })

    it('focuses the current title without navigating and cancels on Escape', async () => {
      const onRenameNote = vi.fn()
      render(<Sidebar {...defaultProps} onRenameNote={onRenameNote} />)
      const input = await openRename()
      expect(input).toHaveValue('Existing Note 1')
      expect(input).toHaveFocus()
      await userEvent.keyboard('{Escape}')
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
      expect(onRenameNote).not.toHaveBeenCalled()
    })

    it('commits the edited title on Enter', async () => {
      const onRenameNote = vi.fn().mockResolvedValue(undefined)
      render(<Sidebar {...defaultProps} onRenameNote={onRenameNote} />)
      await openRename()
      await userEvent.keyboard('Renamed Note{Enter}')
      expect(onRenameNote).toHaveBeenCalledTimes(1)
      expect(onRenameNote).toHaveBeenCalledWith('note-1', 'Renamed Note')
    })

    it('starts rename on double click and skips saving an unchanged title', async () => {
      const onRenameNote = vi.fn()
      render(<Sidebar {...defaultProps} onRenameNote={onRenameNote} />)
      await userEvent.dblClick(screen.getByRole('button', { name: 'Existing Note 1' }))
      expect(screen.getByRole('textbox')).toHaveFocus()
      await userEvent.keyboard('{Enter}')
      expect(onRenameNote).not.toHaveBeenCalled()
    })
  })

  describe('Basic Sidebar', () => {
    it('shows the shared notes title row', () => {
      render(<Sidebar {...defaultProps} />)

      expect(screen.getByRole('button', { name: 'All notes: Switch and list actions' })).toHaveTextContent('All notes')
    })

    it('renders new note button', () => {
      render(<Sidebar {...defaultProps} />)

      expect(screen.getByText('New Note')).toBeInTheDocument()
    })

    it('calls onNewNote when new note button clicked', () => {
      render(<Sidebar {...defaultProps} />)

      fireEvent.click(screen.getByText('New Note'))

      expect(defaultProps.onNewNote).toHaveBeenCalled()
    })
  })
})

describe('Sidebar - delete affordances', () => {
  const folder = {
    id: 'f1',
    name: 'Week 1',
    sort_order: 0,
    is_collapsed: false,
    course_id: null,
    created_at: '',
    updated_at: '',
  }
  const props = {
    selectedNoteId: null as string | null,
    onSelectNote: vi.fn(),
    onNewNote: vi.fn(),
    notes: [] as Note[],
  }

  it('returns focus to the note actions button after cancelling deletion', async () => {
    const user = userEvent.setup()
    const note: Note = { id: 'note-1', title: 'Existing Note 1', htmlContent: '', createdAt: new Date() }
    const onConfirm = vi.fn()
    function NotesWithDialog() {
      const [title, setTitle] = useState('')
      return (
        <>
          <Sidebar {...props} notes={[note]} onDeleteNote={(_, label) => setTitle(label)} />
          <DeleteConfirmDialog
            isOpen={!!title}
            noteTitle={title}
            isDeleting={false}
            recovery="trash"
            onCancel={() => setTitle('')}
            onConfirm={onConfirm}
          />
        </>
      )
    }
    render(<NotesWithDialog />)
    const opener = screen.getByRole('button', { name: 'More actions for Existing Note 1' })
    await user.click(opener)
    await user.click(screen.getByRole('menuitem', { name: 'Delete Note: Existing Note 1' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete Note' })
    expect(dialog).toHaveTextContent(note.title)
    expect(opener).toHaveAttribute('data-dialog-opener')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(onConfirm).not.toHaveBeenCalled()
    expect(opener).not.toHaveAttribute('data-dialog-opener')
    expect(opener).toHaveFocus()
  })

  it('closes the folder delete confirmation with Escape without deleting', async () => {
    const user = userEvent.setup()
    const onDeleteFolder = vi.fn().mockResolvedValue(undefined)
    render(<Sidebar {...props} folders={[folder]} onDeleteFolder={onDeleteFolder} />)

    const opener = screen.getByRole('button', { name: 'More actions for Week 1' })
    await user.click(opener)
    await user.click(screen.getByRole('menuitem', { name: 'Delete Folder' }))
    expect(screen.getByRole('heading', { name: 'Delete Folder' })).toBeInTheDocument()
    expect(opener).toHaveAttribute('data-dialog-opener')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('heading', { name: 'Delete Folder' })).not.toBeInTheDocument()
    expect(onDeleteFolder).not.toHaveBeenCalled()
    expect(opener).not.toHaveAttribute('data-dialog-opener')
    expect(opener).toHaveFocus()
  })
})

describe('Sidebar - file drop to create a note', () => {
  const props = {
    selectedNoteId: null as string | null,
    onSelectNote: vi.fn(),
    onNewNote: vi.fn(),
    notes: [] as Note[],
  }
  const notesList = () => {
    const root = document.querySelector<HTMLElement>('[data-library-root]')
    if (!root) throw new Error('Missing library root')
    return root
  }

  it('shows the drop zone for files from the system and hands the dropped files over', () => {
    const onDropFiles = vi.fn()
    render(<Sidebar {...props} onDropFiles={onDropFiles} />)
    const file = new File(['%PDF'], 'lecture.pdf', { type: 'application/pdf' })

    fireEvent.dragEnter(notesList(), { dataTransfer: { types: ['Files'], files: [] } })
    expect(screen.getByText('Drop files to create a new note')).toBeInTheDocument()

    fireEvent.drop(notesList(), { dataTransfer: { types: ['Files'], files: [file] } })
    expect(onDropFiles).toHaveBeenCalledWith([file])
    expect(screen.queryByText('Drop files to create a new note')).not.toBeInTheDocument()
  })

  it('keeps the drop zone while files move over child elements and clears it when they leave the list', () => {
    render(<Sidebar {...props} onDropFiles={vi.fn()} />)
    const files = { dataTransfer: { types: ['Files'], files: [] } }
    const heading = screen.getByRole('button', { name: 'All notes: Switch and list actions' })

    fireEvent.dragEnter(notesList(), files)
    fireEvent.dragEnter(heading, files)
    fireEvent.dragLeave(heading, files)
    expect(screen.getByText('Drop files to create a new note')).toBeInTheDocument()

    fireEvent.dragLeave(notesList(), files)
    expect(screen.queryByText('Drop files to create a new note')).not.toBeInTheDocument()
  })

  it('shows no drop zone when the page accepts no dropped files', () => {
    render(<Sidebar {...props} />)
    fireEvent.dragEnter(notesList(), { dataTransfer: { types: ['Files'], files: [] } })
    expect(screen.queryByText('Drop files to create a new note')).not.toBeInTheDocument()
  })

  it('ignores in-page drags such as outline handles and links', () => {
    const onDropFiles = vi.fn()
    render(<Sidebar {...props} onDropFiles={onDropFiles} />)

    fireEvent.dragEnter(notesList(), { dataTransfer: { types: ['text/plain'], files: [] } })
    fireEvent.drop(notesList(), { dataTransfer: { types: ['text/plain'], files: [] } })

    expect(screen.queryByText('Drop files to create a new note')).not.toBeInTheDocument()
    expect(onDropFiles).not.toHaveBeenCalled()
  })
})
