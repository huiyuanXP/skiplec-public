import { setTestLanguage, testChineseErrors, testLocale } from '@/test/localeI18n'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type SourceMaterialsLibrary, type TrashEntry } from '../services/api'
import { TRASH_RECOVERY } from '../components/DeleteConfirmDialog'
import { NotificationContainer, NotificationProvider } from '../components/NotificationSystem'
import { ResourceManagement } from './ResourceManagement'

vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? { t: (key: string) => key, i18n: { language: 'en' } },
}))

const { api, captureError } = vi.hoisted(() => ({
  api: {
    listSourceMaterials: vi.fn(),
    replaceSourceMaterial: vi.fn(),
    deleteSourceMaterial: vi.fn(),
    listTrash: vi.fn(),
    restoreTrashItem: vi.fn(),
    deleteTrashItem: vi.fn(),
    emptyTrash: vi.fn(),
  },
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

vi.mock('../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/api')>()),
  apiService: api,
}))
vi.mock('../lib/errors', () => ({ captureError }))

const slides = { id: 'm-slides', name: 'slides.pdf', kind: 'slides' as const, role: 'slides' as const }
const recording = { id: 'm-recording', name: 'lecture.mp4', kind: 'media' as const, role: 'media' as const }
const subtitle = { id: 'm-subtitle', name: 'lecture.srt', kind: 'media' as const, role: 'subtitle' as const }

const library: SourceMaterialsLibrary = {
  courses: [
    {
      id: 'c1',
      name: 'Biology',
      notes: [
        {
          task_id: 'lecture 1',
          title: 'Cell Biology',
          course_id: 'c1',
          materials: [slides, recording],
        },
      ],
    },
    {
      id: null,
      name: null,
      notes: [{ task_id: 'lab', title: 'Lab Notes', course_id: null, materials: [subtitle] }],
    },
  ],
}

const trashEntry: TrashEntry = {
  kind: 'material',
  id: 'trash-1',
  name: 'slides.pdf',
  deleted_at: '2026-12-15T10:00:00',
  expires_at: '2026-12-22T10:00:00',
  days_left: 4,
}

function renderPage() {
  return render(
    <NotificationProvider>
      <NotificationContainer />
      <MemoryRouter initialEntries={['/resource-management']}>
        <Routes>
          <Route path="/resource-management" element={<ResourceManagement />} />
          <Route path="/html-notes" element={<div>notes workbench</div>} />
        </Routes>
      </MemoryRouter>
    </NotificationProvider>,
  )
}

describe('ResourceManagement', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.listSourceMaterials.mockResolvedValue(library)
    api.listTrash.mockResolvedValue([trashEntry])
    api.restoreTrashItem.mockResolvedValue({ success: true })
  })

  testChineseErrors('shows material load errors', async (message, expected) => {
    api.listSourceMaterials.mockRejectedValueOnce(new ApiError(message, 503, 'Unavailable'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  testChineseErrors('shows replacement errors', async (message, expected) => {
    api.replaceSourceMaterial.mockRejectedValueOnce(new ApiError(message, 400, 'Bad Request'))
    renderPage()
    await screen.findByText('slides.pdf')
    fireEvent.change(screen.getByLabelText(/: slides.pdf$/i, { selector: 'input' }), {
      target: { files: [new File(['pdf'], 'slides.pdf', { type: 'application/pdf' })] },
    })
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('shows the encoding hint when a subtitle replacement is rejected', async () => {
    setTestLanguage('zh')
    api.replaceSourceMaterial.mockRejectedValueOnce(
      new ApiError(
        'The text encoding of this subtitle file could not be recognized. Save it as UTF-8, then choose it again.',
        400,
        'Bad Request',
      ),
    )
    renderPage()
    await screen.findByText('lecture.srt')
    fireEvent.change(screen.getByLabelText(/: lecture\.srt$/i, { selector: 'input' }), {
      target: { files: [new File(['bad'], 'lecture.srt', { type: 'text/plain' })] },
    })

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '无法识别这份字幕的文字编码，请另存为 UTF-8 后重新选择。',
    )
  })

  it('asks for a PDF instead of replacing slides with a PowerPoint file', async () => {
    renderPage()
    await screen.findByText('slides.pdf')
    fireEvent.change(screen.getByLabelText('Choose replacement file: slides.pdf'), {
      target: { files: [new File(['ppt'], 'deck.pptx')] },
    })

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'PowerPoint and Keynote files need to be exported to PDF first. Choose the exported PDF.',
    )
    expect(api.replaceSourceMaterial).not.toHaveBeenCalled()
  })

  it('shows a loading state before the library arrives', () => {
    api.listSourceMaterials.mockReturnValue(new Promise(() => undefined))
    renderPage()
    expect(screen.getByRole('heading', { name: 'Resource Management' })).toBeInTheDocument()
    expect(screen.getByText('Loading materials...')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Trash' })).not.toBeInTheDocument()
  })

  it('groups materials by course and note and links each note to the workspace', async () => {
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Biology' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Cell Biology' })).toHaveAttribute('href', '/html-notes?note=lecture%201')
    const biology = screen.getByRole('region', { name: 'Biology' })
    expect(within(biology).getByRole('img', { name: 'Slides' }).closest('li')).toContainElement(
      within(biology).getByTitle('slides.pdf'),
    )
    expect(within(biology).getByRole('img', { name: 'Audio or video recording' }).closest('li')).toContainElement(
      within(biology).getByTitle('lecture.mp4'),
    )

    const uncategorized = screen.getByRole('region', { name: 'Uncategorized' })
    expect(within(uncategorized).getByRole('link', { name: 'Lab Notes' })).toHaveAttribute(
      'href',
      '/html-notes?note=lab',
    )
    expect(within(uncategorized).getByRole('img', { name: 'Subtitle' }).closest('li')).toContainElement(
      within(uncategorized).getByTitle('lecture.srt'),
    )
  })

  it('surfaces a load failure and retries', async () => {
    api.listSourceMaterials.mockRejectedValueOnce(new ApiError('Backend down', 503, 'Unavailable'))
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Backend down')
    expect(captureError).toHaveBeenCalledWith(expect.any(ApiError), 'materials-load')

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: 'Biology' })).toBeInTheDocument()
  })

  it('disables material and Trash actions while a load failure is shown', async () => {
    api.listSourceMaterials
      .mockResolvedValueOnce(library)
      .mockRejectedValueOnce(new ApiError('Reload failed', 503, 'Unavailable'))
    api.deleteSourceMaterial.mockResolvedValue({
      success: true,
      trash_id: 'trash-1',
      source_change: { changed: true, kinds: ['slides'], changed_at: '2026-12-18T00:00:00Z' },
    })
    renderPage()
    await screen.findByRole('heading', { name: 'Biology' })

    await userEvent.click(screen.getByRole('button', { name: 'Delete: slides.pdf' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Reload failed')
    expect(screen.getByRole('button', { name: 'Replace: slides.pdf' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete: slides.pdf' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Trash' })).toBeDisabled()
  })

  it('shows an empty state when no note has source materials', async () => {
    api.listSourceMaterials.mockResolvedValue({ courses: [] })
    renderPage()
    expect(await screen.findByRole('heading', { name: 'No source materials yet' })).toBeInTheDocument()
    expect(
      screen.getByText('Create a note from slides or a recording to see the original files here.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'New note' })).toHaveAttribute('href', '/html-notes?newNote=')
  })

  it('replaces a material with the chosen file and renders the refreshed materials', async () => {
    const newSlides = { id: 'm-new', name: 'new.pdf', kind: 'slides' as const, role: 'slides' as const }
    api.replaceSourceMaterial.mockResolvedValue({
      success: true,
      material: newSlides,
      materials: [newSlides, recording],
      source_change: { changed: true, kinds: ['slides'], changed_at: '2026-12-18T00:00:00Z' },
    })
    renderPage()
    await screen.findByRole('heading', { name: 'Biology' })

    const input = screen.getByLabelText('Choose replacement file: slides.pdf')
    const replace = screen.getByRole('button', { name: 'Replace: slides.pdf' })
    expect(replace).toHaveAccessibleDescription('Replacing this file leaves the note body unchanged.')
    const chooseFile = vi.fn()
    input.addEventListener('click', chooseFile)
    replace.focus()
    await userEvent.keyboard('{Enter}')
    expect(chooseFile).toHaveBeenCalledTimes(1)
    const file = new File(['new-pdf'], 'new.pdf', { type: 'application/pdf' })
    await userEvent.upload(input, file)

    await waitFor(() => expect(api.replaceSourceMaterial).toHaveBeenCalledTimes(1))
    expect(api.replaceSourceMaterial.mock.calls[0].slice(0, 3)).toEqual(['lecture 1', 'm-slides', file])
    expect(await screen.findByText('new.pdf')).toBeInTheDocument()
    expect(screen.queryByText('slides.pdf')).not.toBeInTheDocument()
    expect(
      await screen.findByText('Source material replaced. The note will ask whether to regenerate.'),
    ).toBeInTheDocument()
  })

  it('disables Trash while a replacement is in flight', async () => {
    api.replaceSourceMaterial.mockImplementationOnce((_taskId, _id, _file, progress) => {
      progress(42)
      return new Promise(() => undefined)
    })
    renderPage()
    await screen.findByRole('heading', { name: 'Biology' })

    fireEvent.change(screen.getByLabelText('Choose replacement file: slides.pdf'), {
      target: { files: [new File(['new'], 'new.pdf', { type: 'application/pdf' })] },
    })

    await waitFor(() => expect(api.replaceSourceMaterial).toHaveBeenCalledTimes(1))
    const replace = screen.getByRole('button', { name: 'Replace: slides.pdf', busy: true })
    expect(replace).toHaveTextContent('Replacing 42%')
    expect(replace).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Trash' })).toBeDisabled()
  })

  it('keeps the material and shows the server message when replacement is rejected', async () => {
    api.replaceSourceMaterial.mockRejectedValue(
      new ApiError('Unsupported file type for this material', 400, 'Bad Request'),
    )
    renderPage()
    await screen.findByRole('heading', { name: 'Biology' })

    fireEvent.change(screen.getByLabelText('Choose replacement file: slides.pdf'), {
      target: { files: [new File(['bad'], 'bad.exe', { type: 'application/octet-stream' })] },
    })

    expect(await screen.findByRole('alert')).toHaveTextContent('Unsupported file type for this material')
    expect(screen.getByText('slides.pdf').closest('li')).toContainElement(screen.getByRole('alert'))
    expect(captureError).not.toHaveBeenCalled()
  })

  it('moves a material to Trash after confirmation and restores it through Undo', async () => {
    api.listSourceMaterials
      .mockResolvedValueOnce(library)
      .mockResolvedValueOnce({ courses: [] })
      .mockResolvedValueOnce(library)
    api.deleteSourceMaterial.mockResolvedValue({
      success: true,
      trash_id: 'trash-1',
      source_change: { changed: true, kinds: ['slides'], changed_at: '2026-12-18T00:00:00Z' },
    })
    renderPage()
    await screen.findByRole('heading', { name: 'Biology' })

    await userEvent.click(screen.getByRole('button', { name: 'Delete: slides.pdf' }))
    expect(screen.getByText('Delete source material')).toBeInTheDocument()
    expect(screen.getByText('The note will ask whether to regenerate.')).toBeInTheDocument()
    expect(screen.getByText(TRASH_RECOVERY)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    expect(api.deleteSourceMaterial).toHaveBeenCalledWith('lecture 1', 'm-slides')
    expect(await screen.findByRole('heading', { name: 'No source materials yet' })).toBeInTheDocument()
    expect(await screen.findByText('Moved to Trash')).toBeInTheDocument()
    expect(screen.getByText('Source material moved to Trash. You can restore it for 7 days.')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))

    await waitFor(() => expect(api.restoreTrashItem).toHaveBeenCalledWith('material', 'trash-1'))
    expect(await screen.findByRole('heading', { name: 'Biology' })).toBeInTheDocument()
    expect(api.listSourceMaterials).toHaveBeenCalledTimes(3)
  })

  it('opens the shared Trash dialog and reloads the library after a restore', async () => {
    setTestLanguage('en')
    renderPage()
    await screen.findByRole('heading', { name: 'Biology' })

    await userEvent.click(screen.getByRole('button', { name: 'Trash' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('slides.pdf')).toBeInTheDocument()
    expect(within(dialog).getByText('Source material · Deleted 12/15/2026, 10:00 AM · 4 days left')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Restore: slides.pdf' }))

    await waitFor(() => expect(api.restoreTrashItem).toHaveBeenCalledWith('material', 'trash-1'))
    expect(api.listSourceMaterials).toHaveBeenCalledTimes(2)
  })
})
