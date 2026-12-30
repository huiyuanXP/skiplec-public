import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from './Sidebar'
import type { NoteFolder } from '../services/api'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params
        ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ''))
        : key,
    i18n: { resolvedLanguage: 'en', language: 'en', changeLanguage: vi.fn() },
  }),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { username: 'u' }, logout: vi.fn() }) }))
vi.mock('../contexts/TokenContext', () => ({ useToken: () => ({ balance: 1 }) }))
vi.mock('./NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }),
}))

const folder: NoteFolder = {
  id: 'f1',
  name: 'Week 1',
  sort_order: 0,
  is_collapsed: false,
  course_id: null,
  created_at: '',
  updated_at: '',
}

function renderSidebar(onDeleteFolder: (id: string) => Promise<void>) {
  return render(
    <Sidebar
      selectedNoteId={null}
      onSelectNote={vi.fn()}
      onNewNote={vi.fn()}
      notes={[]}
      folders={[folder]}
      onDeleteFolder={onDeleteFolder}
    />,
  )
}

const openFolderMenu = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'More actions for Week 1' }))
  await userEvent.click(screen.getByRole('menuitem', { name: 'Delete Folder' }))
}

describe('Sidebar folder deletion', () => {
  beforeEach(() => vi.clearAllMocks())

  it('asks for confirmation before deleting a folder from its menu', async () => {
    const onDeleteFolder = vi.fn().mockResolvedValue(undefined)
    renderSidebar(onDeleteFolder)

    await openFolderMenu()

    expect(onDeleteFolder).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Delete Folder' })).toBeInTheDocument()
    expect(screen.getByText('"Week 1"')).toBeInTheDocument()
  })

  it('deletes the folder only after the user confirms', async () => {
    const onDeleteFolder = vi.fn().mockResolvedValue(undefined)
    renderSidebar(onDeleteFolder)

    await openFolderMenu()
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    expect(onDeleteFolder).toHaveBeenCalledWith('f1')
    expect(screen.queryByRole('heading', { name: 'Delete Folder' })).not.toBeInTheDocument()
  })

  it('keeps the folder when the user cancels', async () => {
    const onDeleteFolder = vi.fn().mockResolvedValue(undefined)
    renderSidebar(onDeleteFolder)

    await openFolderMenu()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onDeleteFolder).not.toHaveBeenCalled()
    expect(screen.queryByRole('heading', { name: 'Delete Folder' })).not.toBeInTheDocument()
    expect(screen.getByText('Week 1')).toBeInTheDocument()
  })
})
