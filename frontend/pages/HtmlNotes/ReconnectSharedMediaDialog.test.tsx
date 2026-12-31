import { testChineseErrors } from '@/test/localeI18n'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ReconnectSharedMediaDialog } from './ReconnectSharedMediaDialog'
import type { HtmlNoteView } from './types'

const { mockAttachSharedPdf, mockParseSlidesFromPresignedKeys, mockParseRecordingFromPresignedKey, mockRebuildSharedMedia } =
  vi.hoisted(() => ({
    mockAttachSharedPdf: vi.fn(),
    mockParseSlidesFromPresignedKeys: vi.fn(),
    mockParseRecordingFromPresignedKey: vi.fn(),
    mockRebuildSharedMedia: vi.fn(),
  }))

vi.mock('react-i18next', () => import('@/test/localeI18n'))

vi.mock('../../services/api', () => ({
  apiService: {
    attachSharedPdf: mockAttachSharedPdf,
    parseSlidesFromPresignedKeys: mockParseSlidesFromPresignedKeys,
    parseRecordingFromPresignedKey: mockParseRecordingFromPresignedKey,
    rebuildSharedMedia: mockRebuildSharedMedia,
    getTaskStatus: vi.fn(),
  },
}))

vi.mock('../../components/UserModelSelector', () => ({
  UserModelSelector: () => <div>Parsing model selector</div>,
}))

vi.mock('../../lib/errors', () => ({
  captureError: vi.fn(),
}))

const importedNote: HtmlNoteView = {
  id: 'imported-task-note.md',
  title: 'Imported note',
  htmlContent: '',
  createdAt: new Date(),
  taskId: 'imported-task',
  fileName: 'note.md',
  noteType: 'markdown',
  sharedSourceTaskId: 'source-task',
}

describe('ReconnectSharedMediaDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAttachSharedPdf.mockResolvedValue({
      success: true,
      pdf_hash: 'pdf-hash-42',
      original_name: 'calculus.pdf',
      hash_name: 'pdf-hash-42.pdf',
      restored_citations: 3,
    })
  })

  it('uploads only a PDF without starting either parse pipeline', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onCompleted = vi.fn()

    render(
      <ReconnectSharedMediaDialog selectedNote={importedNote} isOpen onClose={onClose} onCompleted={onCompleted} />,
    )

    expect(screen.getByRole('dialog', { name: 'Connect your PDF' })).toBeInTheDocument()
    expect(screen.getByText('Video uploads are temporarily unavailable.')).toBeInTheDocument()
    expect(screen.queryByText('Parsing model selector')).not.toBeInTheDocument()

    const pdfInput = screen.getByLabelText('PDF file')
    expect(pdfInput).toHaveAttribute('accept', '.pdf,application/pdf')
    const pdf = new File(['%PDF-1.7'], 'calculus.pdf', { type: 'application/pdf' })
    await user.upload(pdfInput, pdf)
    await user.click(screen.getByRole('button', { name: 'Upload PDF' }))

    await waitFor(() => {
      expect(mockAttachSharedPdf).toHaveBeenCalledWith('imported-task', pdf, expect.any(Function))
      expect(onCompleted).toHaveBeenCalledWith('pdf-hash-42')
      expect(onClose).toHaveBeenCalledTimes(1)
    })
    expect(mockParseSlidesFromPresignedKeys).not.toHaveBeenCalled()
    expect(mockParseRecordingFromPresignedKey).not.toHaveBeenCalled()
    expect(mockRebuildSharedMedia).not.toHaveBeenCalled()
  })

  it('shows progress and keeps the PDF dialog open during upload', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    let finish!: (value: { pdf_hash: string }) => void
    mockAttachSharedPdf.mockImplementationOnce((_task, _file, progress) => {
      progress(42)
      return new Promise((resolve) => { finish = resolve })
    })
    render(<ReconnectSharedMediaDialog selectedNote={importedNote} isOpen onClose={onClose} onCompleted={vi.fn()} />)
    await user.upload(screen.getByLabelText('PDF file'), new File(['pdf'], 'lecture.pdf', { type: 'application/pdf' }))
    await user.click(screen.getByRole('button', { name: 'Upload PDF' }))
    expect(screen.getByRole('progressbar', { name: 'PDF upload progress' })).toHaveAttribute('aria-valuenow', '42')
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Skip for now' })).toBeDisabled()
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('presentation'))
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => finish({ pdf_hash: 'attached' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('rejects a non-PDF file before upload', () => {
    render(<ReconnectSharedMediaDialog selectedNote={importedNote} isOpen onClose={vi.fn()} onCompleted={vi.fn()} />)

    const video = new File(['video'], 'lecture.mp4', { type: 'video/mp4' })
    fireEvent.change(screen.getByLabelText('PDF file'), { target: { files: [video] } })

    expect(screen.getByText('Choose a PDF file.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Upload PDF' })).toBeDisabled()
    expect(mockAttachSharedPdf).not.toHaveBeenCalled()
  })

  testChineseErrors('shows a PDF upload failure', async (message, expected) => {
    mockAttachSharedPdf.mockRejectedValueOnce(new Error(message))
    render(<ReconnectSharedMediaDialog selectedNote={importedNote} isOpen onClose={vi.fn()} onCompleted={vi.fn()} />)
    const pdf = new File(['%PDF-1.7'], 'calculus.pdf', { type: 'application/pdf' })
    await userEvent.upload(screen.getByLabelText('PDF 文件'), pdf)
    await userEvent.click(screen.getByRole('button', { name: '上传 PDF' }))
    expect(await screen.findByText(expected)).toBeVisible()
  })

  it('keeps the guide open after upload failure and allows retry', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onCompleted = vi.fn()
    mockAttachSharedPdf.mockRejectedValueOnce(new Error('Storage unavailable')).mockResolvedValueOnce({
      success: true,
      pdf_hash: 'retry-hash',
      original_name: 'calculus.pdf',
      hash_name: 'retry-hash.pdf',
      restored_citations: 1,
    })

    render(
      <ReconnectSharedMediaDialog selectedNote={importedNote} isOpen onClose={onClose} onCompleted={onCompleted} />,
    )

    const pdf = new File(['%PDF-1.7'], 'calculus.pdf', { type: 'application/pdf' })
    await user.upload(screen.getByLabelText('PDF file'), pdf)
    await user.click(screen.getByRole('button', { name: 'Upload PDF' }))

    expect(await screen.findByText('Storage unavailable')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Connect your PDF' })).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Upload PDF' }))
    await waitFor(() => {
      expect(mockAttachSharedPdf).toHaveBeenCalledTimes(2)
      expect(onCompleted).toHaveBeenCalledWith('retry-hash')
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })
})
