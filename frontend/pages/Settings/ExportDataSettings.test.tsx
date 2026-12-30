import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../services/api/client'
import { ExportDataSettings } from './ExportDataSettings'

const mocks = vi.hoisted(() => ({
  startAccountExport: vi.fn(),
  getTaskStatus: vi.fn(),
  createAccountExportDownloadLink: vi.fn(),
}))

vi.mock('../../services/api', () => ({
  apiService: {
    startAccountExport: (...args: unknown[]) => mocks.startAccountExport(...args),
    getTaskStatus: (...args: unknown[]) => mocks.getTaskStatus(...args),
    createAccountExportDownloadLink: (...args: unknown[]) => mocks.createAccountExportDownloadLink(...args),
  },
}))

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => {
  await i18n.changeLanguage('en')
  vi.clearAllMocks()
})

describe('ExportDataSettings', () => {
  it('explains an export polling failure and keeps retry available', async () => {
    await i18n.changeLanguage('zh')
    mocks.startAccountExport.mockResolvedValueOnce({ task_id: 'task-1', status: 'processing', existing: false })
    mocks.getTaskStatus.mockRejectedValueOnce(new Error('Failed to fetch'))
    render(<ExportDataSettings />)

    await userEvent.click(screen.getByRole('button', { name: '开始导出' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('导出未能完成。网络请求失败。请检查网络连接后重试。')
    expect(screen.getByRole('button', { name: '重试导出' })).toBeEnabled()
  })

  it('starts an export, follows the task and downloads the ready file', async () => {
    let anchorClick: { href: string; connected: boolean } | null = null
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      anchorClick = { href: this.getAttribute('href') ?? '', connected: this.isConnected }
    })
    mocks.startAccountExport.mockResolvedValue({ task_id: 'task-1', status: 'processing', existing: false })
    mocks.getTaskStatus
      .mockResolvedValueOnce({ status: 'processing' })
      .mockResolvedValueOnce({ status: 'completed', result: { export_id: 'export-1' } })
    mocks.createAccountExportDownloadLink.mockResolvedValue({
      url: '/api/account/exports/export-1/download?token=one-time',
      expires_at: '2026-12-18T00:00:00Z',
    })
    const user = userEvent.setup()
    render(<ExportDataSettings pollIntervalMs={5} />)

    await user.click(screen.getByRole('button', { name: 'Start export' }))

    expect(screen.getByRole('button', { name: 'Start export' })).toBeDisabled()
    expect(screen.getByText('Preparing export...')).toBeInTheDocument()
    const download = await screen.findByRole('button', { name: 'Download' }, { timeout: 2000 })
    await user.click(download)

    await waitFor(() => expect(mocks.createAccountExportDownloadLink).toHaveBeenCalledWith('export-1'))
    await waitFor(() => expect(anchorClick).toEqual({
      href: '/api/account/exports/export-1/download?token=one-time',
      connected: true,
    }))
    expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled()
    expect(mocks.getTaskStatus).toHaveBeenCalledWith('task-1')
    expect(await screen.findByText('Download started. The link can be used once.')).toBeInTheDocument()
    expect(document.querySelector('a[href^="/api/account/exports/"]')).toBeNull()
    clickSpy.mockRestore()
  })

  it('shows fixed copy for a failed export and retries it', async () => {
    mocks.startAccountExport
      .mockResolvedValueOnce({ task_id: 'task-1', status: 'processing', existing: false })
      .mockResolvedValueOnce({ task_id: 'task-2', status: 'processing', existing: false })
    mocks.getTaskStatus
      .mockResolvedValueOnce({
        status: 'failed',
        error_message: 'Export failed: disk full',
        result: { error_code: 'export_failed' },
      })
      .mockResolvedValueOnce({ status: 'completed', result: { export_id: 'export-2' } })
    const user = userEvent.setup()
    render(<ExportDataSettings pollIntervalMs={5} />)

    await user.click(screen.getByRole('button', { name: 'Start export' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The export could not be completed.')
    expect(alert).not.toHaveTextContent('disk full')
    await user.click(screen.getByRole('button', { name: 'Retry export' }))

    expect(await screen.findByRole('button', { name: 'Download' }, { timeout: 2000 })).toBeInTheDocument()
    expect(mocks.startAccountExport).toHaveBeenCalledTimes(2)
    expect(mocks.getTaskStatus).toHaveBeenLastCalledWith('task-2')
  })

  it('shows the size limit copy when the export is too large', async () => {
    mocks.startAccountExport.mockResolvedValue({ task_id: 'task-large', status: 'processing', existing: false })
    mocks.getTaskStatus.mockResolvedValue({
      status: 'failed',
      error_message: 'internal detail',
      result: { error_code: 'export_too_large' },
    })
    const user = userEvent.setup()
    render(<ExportDataSettings pollIntervalMs={5} />)

    await user.click(screen.getByRole('button', { name: 'Start export' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Your account data is too large to export (limit 1.5 GiB).')
    expect(alert).not.toHaveTextContent('internal detail')
  })

  it('shows the reason when starting an export fails', async () => {
    mocks.startAccountExport.mockRejectedValueOnce(new ApiError('Export already running', 409, 'Conflict'))
    const user = userEvent.setup()
    render(<ExportDataSettings pollIntervalMs={5} />)

    await user.click(screen.getByRole('button', { name: 'Start export' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The export could not be completed.')
    expect(alert).toHaveTextContent('Export already running')
    expect(screen.getByRole('button', { name: 'Retry export' })).toBeEnabled()
    expect(mocks.getTaskStatus).not.toHaveBeenCalled()
  })

  it('follows an existing export without overlapping polls', async () => {
    let resolveTask!: (value: unknown) => void
    mocks.startAccountExport.mockResolvedValue({ task_id: 'task-existing', status: 'processing', existing: true })
    mocks.getTaskStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTask = resolve
        }),
    )
    const user = userEvent.setup()
    render(<ExportDataSettings pollIntervalMs={5} />)

    await user.click(screen.getByRole('button', { name: 'Start export' }))

    expect(
      await screen.findByText('An export was already in progress, so this page follows that existing export.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start export' })).toBeDisabled()
    expect(screen.getByText('Preparing export...')).toBeInTheDocument()
    await waitFor(() => expect(mocks.getTaskStatus).toHaveBeenCalledTimes(1))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(mocks.getTaskStatus).toHaveBeenCalledTimes(1)
    expect(mocks.startAccountExport).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveTask({ status: 'completed', result: { export_id: 'export-existing' } })
    })
    expect(await screen.findByRole('button', { name: 'Download' }, { timeout: 2000 })).toBeInTheDocument()
  })

  it('stops polling when the section unmounts', async () => {
    mocks.startAccountExport.mockResolvedValue({ task_id: 'task-unmount', status: 'processing', existing: false })
    mocks.getTaskStatus.mockResolvedValue({ status: 'processing' })
    const user = userEvent.setup()
    const { unmount } = render(<ExportDataSettings pollIntervalMs={50} />)

    await user.click(screen.getByRole('button', { name: 'Start export' }))
    await waitFor(() => expect(mocks.getTaskStatus).toHaveBeenCalled())
    unmount()
    const callsAtUnmount = mocks.getTaskStatus.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 90))

    expect(mocks.getTaskStatus).toHaveBeenCalledTimes(callsAtUnmount)
  })
})
