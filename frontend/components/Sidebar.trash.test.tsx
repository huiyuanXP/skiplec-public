import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from './Sidebar'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { resolvedLanguage: 'en', language: 'en', changeLanguage: vi.fn() },
  }),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { username: 'u' }, logout: vi.fn() }) }))
vi.mock('../contexts/TokenContext', () => ({ useToken: () => ({ balance: 1 }) }))
vi.mock('./NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }),
}))

const { listTrash } = vi.hoisted(() => ({ listTrash: vi.fn() }))
vi.mock('../services/api', () => ({ apiService: { listTrash } }))

function renderSidebar(onTrashRestored?: () => void) {
  return render(
    <Sidebar
      selectedNoteId={null}
      onSelectNote={vi.fn()}
      onNewNote={vi.fn()}
      notes={[]}
      onTrashRestored={onTrashRestored}
    />,
  )
}

describe('Sidebar trash entry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listTrash.mockResolvedValue([])
  })

  it('opens the Trash view from the footer icon beside New Note', async () => {
    renderSidebar(vi.fn())

    const entry = screen.getByRole('button', { name: 'Trash' })
    expect(screen.getByRole('button', { name: 'New Note' }).compareDocumentPosition(entry)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    await userEvent.click(entry)

    expect(await screen.findByRole('dialog', { name: 'Trash' })).toBeInTheDocument()
    expect(listTrash).toHaveBeenCalledTimes(1)
  })

  it('closes the Trash view again', async () => {
    renderSidebar(vi.fn())

    await userEvent.click(screen.getByRole('button', { name: 'Trash' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Close' }))

    expect(screen.queryByRole('dialog', { name: 'Trash' })).not.toBeInTheDocument()
  })

  it('has no Trash entry when the page does not handle restores', () => {
    renderSidebar(undefined)

    expect(screen.queryByRole('button', { name: 'Trash' })).not.toBeInTheDocument()
  })
})
