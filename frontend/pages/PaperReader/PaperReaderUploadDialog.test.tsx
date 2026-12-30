import { errorCases, setTestLanguage, testLocale } from '@/test/localeI18n'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService } from '../../services/api'
import type { PaperReaderUploadResponse } from '../../services/api/types'
import { PaperReaderUploadDialog } from './PaperReaderUploadDialog'

const mockNavigate = vi.hoisted(() => vi.fn())

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mockNavigate,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? ({ t: (key: string) => key }),
}))

vi.mock('../../services/api', () => ({ apiService: { uploadPaperReaderDocument: vi.fn() } }))

let localAuthMode = true
vi.mock('../../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() { return localAuthMode },
}))

describe('PaperReaderUploadDialog', () => {
  beforeEach(() => {
    localAuthMode = true
    mockNavigate.mockReset()
  })

  it('labels the upload controls and explains mismatched file names in Chinese', () => {
    setTestLanguage('zh')
    render(<PaperReaderUploadDialog isOpen onClose={vi.fn()} onUploaded={vi.fn()} />)
    expect(screen.getByRole('dialog', { name: '上传论文' })).toBeVisible()
    expect(screen.getByRole('heading', { name: '上传论文' })).toBeVisible()
    expect(screen.getByText('拖放 PDF 到这里，或点击选择文件')).toBeVisible()
    expect(screen.getByText('选择 JSON')).not.toBeVisible()
    fireEvent.click(screen.getByText('已有解析结果？'))
    expect(screen.getByText('选择 JSON')).toBeVisible()
    fireEvent.change(screen.getByLabelText('PDF 文件'), {
      target: { files: [new File(['%PDF'], 'paper.pdf')] },
    })
    fireEvent.change(screen.getByLabelText('MinerU JSON 文件'), {
      target: { files: [new File(['{}'], 'result.json')] },
    })
    expect(screen.getByText('文件名不一致。请选择论文文件夹和文件列表中显示的名称。')).toBeVisible()
    expect(screen.getByRole('combobox', { name: '建议的论文名称' })).toHaveValue('paper')
    expect(screen.getByRole('textbox', { name: '论文显示名称' })).toHaveValue('paper')
    expect(screen.getByRole('button', { name: '取消' })).toBeVisible()
    expect(screen.getByRole('button', { name: '上传' })).toBeEnabled()
  })

  it.each([
    {
      locale: 'zh', pdf: 'PDF 文件', summary: '已有解析结果？', json: 'MinerU JSON 文件', submit: '上传',
      parse: '只上传 PDF 时，文件会发送到 MinerU 解析。',
      direct: '将直接导入 JSON 中的解析结果。',
    },
    {
      locale: 'en', pdf: 'PDF file', summary: 'Already have a parse result?', json: 'MinerU JSON file', submit: 'Upload',
      parse: 'If you upload only a PDF, it will be sent to MinerU for parsing.',
      direct: 'The parse result will be imported directly from the JSON file.',
    },
  ] as const)('explains the upload destination in $locale', ({ locale, pdf, summary, json, submit, parse, direct }) => {
    setTestLanguage(locale)
    render(<PaperReaderUploadDialog isOpen onClose={vi.fn()} onUploaded={vi.fn()} />)
    fireEvent.change(screen.getByLabelText(pdf), { target: { files: [new File(['%PDF'], 'paper.pdf')] } })
    expect(screen.getByText(summary).closest('details')).not.toHaveAttribute('open')
    const upload = screen.getByRole('button', { name: submit })
    expect(screen.getByText(parse)).toBeVisible()
    expect(upload).toHaveAccessibleDescription(parse)
    fireEvent.click(screen.getByText(summary))
    const jsonInput = screen.getByLabelText(json)
    fireEvent.change(jsonInput, { target: { files: [new File(['{}'], 'paper.json')] } })
    expect(screen.getByText(direct)).toBeVisible()
    expect(upload).toHaveAccessibleDescription(direct)
    expect(screen.queryByText(parse)).not.toBeInTheDocument()
    fireEvent.change(jsonInput, { target: { files: [] } })
    expect(screen.getByText(parse)).toBeVisible()
  })

  it.each(['PDF', 'JSON'])('blocks submission after an invalid %s replacement until reselected', async (kind) => {
    const upload = vi.mocked(apiService.uploadPaperReaderDocument).mockClear()
    render(<PaperReaderUploadDialog isOpen onClose={vi.fn()} onUploaded={vi.fn()} />)
    const pdf = screen.getByLabelText('PDF file')
    fireEvent.click(screen.getByText('Already have a parse result?'))
    const json = screen.getByLabelText('MinerU JSON file')
    const pdfFile = new File(['%PDF'], 'paper.pdf')
    const jsonFile = new File(['{}'], 'paper.json')
    const invalid = new File(['invalid'], 'other.docx')
    const submit = screen.getByRole('button', { name: 'Upload' })
    fireEvent.drop(pdf, { dataTransfer: { files: [pdfFile] } })
    fireEvent.change(json, { target: { files: [jsonFile] } })
    expect(submit).toBeEnabled()
    if (kind === 'PDF') fireEvent.drop(pdf, { dataTransfer: { files: [invalid] } })
    else fireEvent.change(json, { target: { files: [invalid] } })
    expect(screen.getByRole('alert')).toHaveTextContent('Select one ' + kind + ' file.')
    expect(submit).toBeDisabled()
    const form = pdf.closest('form')
    assert(form)
    fireEvent.submit(form)
    expect(upload).not.toHaveBeenCalled()

    const replacement = new File(['replacement'], 'paper.' + kind.toLowerCase())
    fireEvent.change(kind === 'PDF' ? pdf : json, { target: { files: [replacement] } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(submit).toBeEnabled()
    upload.mockReturnValueOnce(new Promise(() => {}))
    await userEvent.click(submit)
    expect(upload).toHaveBeenCalledOnce()
    expect(upload.mock.calls[0][0].pdfFile).toBe(kind === 'PDF' ? replacement : pdfFile)
    expect(upload.mock.calls[0][0].jsonFile).toBe(kind === 'JSON' ? replacement : jsonFile)
  })

  it('allows dismissal with Escape and the backdrop before submitting', async () => {
    const onClose = vi.fn()
    render(<PaperReaderUploadDialog isOpen onClose={onClose} onUploaded={vi.fn()} />)
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('presentation'))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('rejects a non-PDF drop and submits the PDF, optional JSON and edited name once', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    vi.mocked(apiService.uploadPaperReaderDocument).mockClear().mockReturnValueOnce(new Promise(() => {}))
    render(<PaperReaderUploadDialog isOpen onClose={onClose} onUploaded={vi.fn()} />)
    const pdfFile = new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })
    const jsonFile = new File(['{}'], 'result.json', { type: 'application/json' })
    const dropZone = screen.getByText('Drop a PDF here or click to choose one')
    fireEvent.drop(dropZone, { dataTransfer: { files: [jsonFile] } })
    expect(screen.getByRole('alert')).toHaveTextContent('Select one PDF file.')
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled()
    fireEvent.drop(dropZone, { dataTransfer: { files: [pdfFile] } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const summary = screen.getByText('Already have a parse result?')
    summary.focus()
    await user.keyboard('{Enter}')
    await user.upload(screen.getByLabelText('MinerU JSON file'), jsonFile)
    expect(screen.getByText('result.json')).toBeVisible()
    const name = screen.getByRole('textbox', { name: 'Paper display name' })
    await user.clear(name)
    await user.type(name, '  My paper  ')
    await user.dblClick(screen.getByRole('button', { name: 'Upload' }))
    expect(apiService.uploadPaperReaderDocument).toHaveBeenCalledOnce()
    expect(apiService.uploadPaperReaderDocument).toHaveBeenCalledWith({
      pdfFile,
      jsonFile,
      displayName: 'My paper',
      target: { folderId: null, courseId: null },
    })
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('presentation'))
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it.each([
    ...errorCases,
    ['', 'PDF 上传失败。请稍后重试。'],
    ['MinerU 未配置', '尚未配置 MinerU。自部署版请在设置 → 模型中填写 MinerU token。托管版请联系管理员。'],
  ])('shows upload errors in Chinese for %s', async (message, expected) => {
    setTestLanguage('zh')
    vi.mocked(apiService.uploadPaperReaderDocument).mockRejectedValueOnce(new Error(message))
    render(<PaperReaderUploadDialog isOpen onClose={vi.fn()} onUploaded={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('PDF 文件'), {
      target: { files: [new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.click(screen.getByRole('button', { name: '上传' }))
    expect(await screen.findByText(expected)).toBeInTheDocument()
  })

  it('links an unconfigured MinerU error to its settings item and closes the dialog first', async () => {
    setTestLanguage('en')
    const onClose = vi.fn()
    vi.mocked(apiService.uploadPaperReaderDocument).mockRejectedValueOnce(new Error('MinerU 未配置'))
    render(<PaperReaderUploadDialog isOpen onClose={onClose} onUploaded={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('PDF file'), {
      target: { files: [new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))

    const link = await screen.findByRole('button', { name: 'Open model settings' })
    fireEvent.click(link)

    expect(onClose).toHaveBeenCalledOnce()
    expect(mockNavigate).toHaveBeenCalledWith('/setting?section=models#mineru')
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(mockNavigate.mock.invocationCallOrder[0])
  })

  it('shows the unconfigured MinerU error without a settings link in the hosted edition', async () => {
    localAuthMode = false
    setTestLanguage('en')
    vi.mocked(apiService.uploadPaperReaderDocument).mockRejectedValueOnce(new Error('MinerU 未配置'))
    render(<PaperReaderUploadDialog isOpen onClose={vi.fn()} onUploaded={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('PDF file'), {
      target: { files: [new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(
      'MinerU is not configured. If you self-host, enter your MinerU token in Settings → Models. On the hosted edition, contact the administrator.',
    )
    expect(screen.queryByRole('button', { name: 'Open model settings' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Add an API key/)).not.toBeInTheDocument()
  })

  it('leaves other upload errors without a settings link', async () => {
    setTestLanguage('en')
    vi.mocked(apiService.uploadPaperReaderDocument).mockRejectedValueOnce(new Error('Failed to fetch'))
    render(<PaperReaderUploadDialog isOpen onClose={vi.fn()} onUploaded={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('PDF file'), {
      target: { files: [new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch')
    expect(screen.queryByRole('button', { name: 'Open model settings' })).not.toBeInTheDocument()
  })

  it('explains that existing annotations stay behind only while a MinerU JSON file is selected', () => {
    render(<PaperReaderUploadDialog isOpen onClose={vi.fn()} onUploaded={vi.fn()} />)
    fireEvent.click(screen.getByText('Already have a parse result?'))
    const jsonInput = screen.getByLabelText('MinerU JSON file')

    fireEvent.change(screen.getByLabelText('PDF file'), {
      target: { files: [new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })] },
    })
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
    expect(jsonInput).not.toHaveAttribute('aria-describedby')

    fireEvent.change(jsonInput, {
      target: { files: [new File(['{}'], 'paper.json', { type: 'application/json' })] },
    })
    const note = screen.getByRole('note')
    expect(note).toHaveTextContent(
      'The new parse result creates a new paper. Highlights and notes on existing papers stay with those papers and are not carried over.',
    )
    expect(jsonInput).toHaveAttribute('aria-describedby', note.id)

    fireEvent.change(jsonInput, { target: { files: [] } })
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
    expect(jsonInput).not.toHaveAttribute('aria-describedby')
  })

  describe('folder destination', () => {
    const folders = [
      { id: 'f1', label: 'Reading' },
      { id: 'f2', label: 'Archive' },
    ]
    const completed = { document_id: 'doc-1', status: 'completed' } as PaperReaderUploadResponse

    function selectPdf(): File {
      const pdfFile = new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })
      fireEvent.change(screen.getByLabelText('PDF file'), { target: { files: [pdfFile] } })
      return pdfFile
    }

    it('hides the folder row when there are no folders', () => {
      render(<PaperReaderUploadDialog isOpen onClose={vi.fn()} onUploaded={vi.fn()} />)
      expect(screen.queryByLabelText('Save to folder')).not.toBeInTheDocument()
    })

    it('defaults to the target folder and lists top level first', () => {
      render(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={folders}
          target={{ folderId: 'f1', courseId: 'c1' }}
        />,
      )
      const select = screen.getByLabelText('Save to folder')
      expect(select).toHaveValue('f1')
      expect(Array.from((select as HTMLSelectElement).options).map((option) => option.textContent)).toEqual([
        'Top level',
        'Reading',
        'Archive',
      ])
    })

    it('keeps the user choice when folders refresh', () => {
      const { rerender } = render(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={folders}
          target={{ folderId: 'f1', courseId: null }}
        />,
      )
      const select = screen.getByLabelText('Save to folder')
      fireEvent.change(select, { target: { value: 'f2' } })
      expect(select).toHaveValue('f2')

      rerender(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={[...folders, { id: 'f3', label: 'Later' }]}
          target={{ folderId: 'f1', courseId: null }}
        />,
      )
      expect(screen.getByLabelText('Save to folder')).toHaveValue('f2')
    })

    it('falls back to top level when the selected folder disappears', () => {
      const { rerender } = render(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={folders}
          target={{ folderId: 'f1', courseId: null }}
        />,
      )
      expect(screen.getByLabelText('Save to folder')).toHaveValue('f1')
      rerender(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={[folders[1]]}
          target={{ folderId: 'f1', courseId: null }}
        />,
      )
      expect(screen.getByLabelText('Save to folder')).toHaveValue('')
    })

    it('resets to the new target when reopened', () => {
      const { rerender } = render(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={folders}
          target={{ folderId: 'f1', courseId: null }}
        />,
      )
      fireEvent.change(screen.getByLabelText('Save to folder'), { target: { value: 'f2' } })
      rerender(
        <PaperReaderUploadDialog
          isOpen={false}
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={folders}
          target={{ folderId: 'f2', courseId: null }}
        />,
      )
      rerender(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={folders}
          target={{ folderId: 'f2', courseId: null }}
        />,
      )
      expect(screen.getByLabelText('Save to folder')).toHaveValue('f2')
    })

    it('submits the chosen folder with the target course and reports the same target', async () => {
      const onUploaded = vi.fn()
      const upload = vi.mocked(apiService.uploadPaperReaderDocument).mockReset().mockResolvedValueOnce(completed)
      render(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={onUploaded}
          folders={folders}
          target={{ folderId: 'f1', courseId: 'c1' }}
        />,
      )
      const pdfFile = selectPdf()
      fireEvent.change(screen.getByLabelText('Save to folder'), { target: { value: 'f2' } })
      await userEvent.click(screen.getByRole('button', { name: 'Upload' }))

      const expectedTarget = { folderId: 'f2', courseId: 'c1' }
      expect(upload).toHaveBeenCalledOnce()
      expect(upload).toHaveBeenCalledWith({
        pdfFile,
        jsonFile: undefined,
        displayName: 'paper',
        target: expectedTarget,
      })
      expect(onUploaded).toHaveBeenCalledWith(completed, expectedTarget)
    })

    it('keeps the chosen folder after a failed upload', async () => {
      vi.mocked(apiService.uploadPaperReaderDocument).mockReset().mockRejectedValueOnce(new Error('Failed to upload'))
      render(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={folders}
          target={{ folderId: 'f1', courseId: null }}
        />,
      )
      selectPdf()
      fireEvent.change(screen.getByLabelText('Save to folder'), { target: { value: 'f2' } })
      await userEvent.click(screen.getByRole('button', { name: 'Upload' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('Failed to upload')
      expect(screen.getByLabelText('Save to folder')).toHaveValue('f2')
    })

    it('disables the folder select and uploads once while upload is in flight', async () => {
      const upload = vi.mocked(apiService.uploadPaperReaderDocument).mockReset().mockReturnValueOnce(new Promise(() => {}))
      render(
        <PaperReaderUploadDialog
          isOpen
          onClose={vi.fn()}
          onUploaded={vi.fn()}
          folders={folders}
          target={{ folderId: 'f1', courseId: null }}
        />,
      )
      selectPdf()
      await userEvent.dblClick(screen.getByRole('button', { name: 'Upload' }))

      expect(upload).toHaveBeenCalledOnce()
      expect(screen.getByLabelText('Save to folder')).toBeDisabled()
    })
  })
})
