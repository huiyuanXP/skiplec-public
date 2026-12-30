import { createLocaleI18n, fetchError } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { SharesSettings } from './SharesSettings'
import { apiService } from '@/services/api'

vi.mock('@/services/api', () => ({ apiService: { listShares: vi.fn(), createShare: vi.fn(), disableShare: vi.fn() } }))
const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => { await i18n.changeLanguage('en') })

// Expiry follows the clock because the component judges usability against it.
const shareRow = () => ({
  share_id: 'opaque',
  is_revoked: false,
  task_id: 'note',
  title: 'Optics',
  share_path: '/shared/opaque',
  visit_count: 12,
  created_at: '2026-06-01',
  expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  last_visited_at: null,
  is_active: true,
})
const row = shareRow()
const renderShares = (active?: boolean) => render(<SharesSettings active={active} />, { wrapper: MemoryRouter })
describe('Shares', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true
    }
    HTMLDialogElement.prototype.close = function () {
      this.open = false
    }
    vi.mocked(apiService.listShares).mockResolvedValue([row])
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('updates the load failure after a retry and translates it on language change', async () => {
    vi.mocked(apiService.listShares)
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockRejectedValueOnce(new Error('storage: response lost'))
    renderShares()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load shares. Failed to fetch. Check your network connection, then try again.')
    await act(async () => { await i18n.changeLanguage('zh') })
    expect(alert).toHaveTextContent('无法加载分享信息。网络请求失败。请检查网络连接后重试。')
    await userEvent.click(within(alert).getByRole('button'))
    expect(alert).toHaveTextContent('无法加载分享信息。storage: response lost')
  })

  it.each([
    ['续期 30 天', '续期失败。'],
    ['撤销', '撤销链接失败。'],
    ['复制链接', '复制链接失败。'],
  ])('keeps the cause of a failed %s action', async (button, action) => {
    await i18n.changeLanguage('zh')
    const user = userEvent.setup()
    const cause = new Error('Failed to fetch')
    vi.mocked(apiService.createShare).mockRejectedValueOnce(cause)
    vi.mocked(apiService.disableShare).mockRejectedValueOnce(cause)
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(cause)
    renderShares()
    await user.click(await screen.findByText(button))
    if (button === '撤销') await user.click(screen.getByText('撤销链接'))
    expect(await screen.findByRole('alert')).toHaveTextContent(action + fetchError[1])
  })

  it('copies the public URL, renews and requires confirmation before revoking', async () => {
    const user = userEvent.setup()
    vi.mocked(apiService.createShare).mockResolvedValue({ ...row, visit_count: 13 })
    vi.mocked(apiService.disableShare).mockResolvedValue({ success: true })
    renderShares()
    expect(await screen.findByText('Optics')).toBeVisible()
    // A working link carries no status label.
    expect(screen.getByRole('listitem')).not.toHaveTextContent(/Active|Expired|Not verified/)
    await user.click(screen.getByText('Copy link'))
    expect(await navigator.clipboard.readText()).toBe(location.origin + row.share_path)
    await user.click(screen.getByText('Renew 30 days'))
    expect(apiService.createShare).toHaveBeenCalledWith('note', 30, 'opaque')
    expect(await screen.findByText(/Visits 13/)).toBeVisible()
    await user.click(screen.getByText('Revoke'))
    await user.click(screen.getByText('Cancel'))
    expect(apiService.disableShare).not.toHaveBeenCalled()
    await user.click(screen.getByText('Revoke'))
    await user.click(screen.getByText('Revoke link'))
    expect(apiService.disableShare).toHaveBeenCalledWith('note', 'opaque')
    expect(await screen.findByText('No shared notes yet')).toBeVisible()
  })

  it('reopens the revocation confirmation when Chrome closes it while revoking', async () => {
    let finish!: (result: { success: boolean }) => void
    vi.mocked(apiService.disableShare).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    renderShares()
    await userEvent.click(await screen.findByText('Revoke'))
    await userEvent.click(screen.getByText('Revoke link'))
    const confirmation = screen.getByRole('dialog', { name: 'Revoke public link?' })
    fireEvent(confirmation, new Event('cancel', { cancelable: true }))
    fireEvent(confirmation, new Event('cancel', { cancelable: true }))
    confirmation.open = false
    fireEvent(confirmation, new Event('close'))

    expect(confirmation.open).toBe(true)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    await act(async () => finish({ success: true }))
    expect(await screen.findByText('No shared notes yet')).toBeVisible()
  })

  it('keeps the row and asks for a refresh when another tab replaced the link', async () => {
    vi.mocked(apiService.disableShare).mockRejectedValue({ statusCode: 404 })
    renderShares()
    await userEvent.click(await screen.findByText('Revoke'))
    await userEvent.click(screen.getByText('Revoke link'))
    expect(await screen.findByRole('alert')).toHaveTextContent('This share changed.')
    expect(screen.getByText('Optics')).toBeVisible()
  })

  it('shows an empty list with the way to create a link', async () => {
    vi.mocked(apiService.listShares).mockResolvedValue([])
    renderShares()
    expect(await screen.findByText('No shared notes yet')).toBeVisible()
    expect(screen.getByText('Open a note and choose Share under More actions in its title row to create a link.')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Go to notes' })).toHaveAttribute('href', '/html-notes')
  })

  it('distinguishes load failure from an empty list', async () => {
    vi.mocked(apiService.listShares).mockRejectedValue(new Error())
    renderShares()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load shares.')
    expect(screen.queryByText('No shared notes yet')).toBeNull()
  })

  it('keeps expired shares after renewal failure', async () => {
    vi.mocked(apiService.listShares).mockResolvedValue([{ ...row, is_active: false }])
    vi.mocked(apiService.createShare).mockRejectedValue(new Error())
    renderShares()
    expect(await screen.findByText('Copy link')).toBeDisabled()
    await userEvent.click(screen.getByText('Renew 30 days'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not renew link.')
    expect(screen.getByText('Optics')).toBeVisible()
  })

  it('shows permanent shares as never expiring and keeps copy and revoke without renewal', async () => {
    vi.mocked(apiService.listShares).mockResolvedValue([{ ...row, expires_at: null, is_active: true }])
    vi.mocked(apiService.disableShare).mockResolvedValue({ success: true })
    renderShares()
    expect(await screen.findByText(/Never expires/)).toBeVisible()
    expect(screen.queryByText('Renew 30 days')).toBeNull()
    await userEvent.click(screen.getByText('Copy link'))
    expect(await navigator.clipboard.readText()).toBe(location.origin + row.share_path)
    await userEvent.click(screen.getByText('Revoke'))
    await userEvent.click(screen.getByText('Revoke link'))
    expect(apiService.disableShare).toHaveBeenCalledWith('note', 'opaque')
  })

  it('disables copying once expires_at has passed even when the server marked it active', async () => {
    vi.mocked(apiService.listShares).mockResolvedValue([
      { ...row, is_active: true, expires_at: '2020-01-01T00:00:00Z' },
    ])
    renderShares()
    expect(await screen.findByText('Expired')).toBeVisible()
    expect(screen.getByText('Copy link')).toBeDisabled()
    await userEvent.click(screen.getByText('Copy link'))
    expect(screen.queryByText('Link copied')).toBeNull()
    expect(screen.getByText('Renew 30 days')).toBeEnabled()
  })

  it('marks a link invalid and disables copying when a 404 refresh fails', async () => {
    vi.mocked(apiService.listShares).mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error())
    vi.mocked(apiService.disableShare).mockRejectedValue({ statusCode: 404 })
    renderShares()
    await userEvent.click(await screen.findByText('Revoke'))
    await userEvent.click(screen.getByText('Revoke link'))
    expect(await screen.findByText('This share changed. Retry to see the latest links.')).toBeVisible()
    expect(apiService.listShares).toHaveBeenCalledTimes(2)
    expect(await screen.findByText('No longer active')).toBeVisible()
    expect(screen.getByText('Copy link')).toBeDisabled()
    expect(screen.getByText('Optics')).toBeVisible()
    await userEvent.click(screen.getByText('Copy link'))
    expect(screen.queryByText('Link copied')).toBeNull()
    expect(screen.getByText('This share changed. Retry to see the latest links.')).toBeVisible()
  })

  it('retries a failed 404 refresh in place and drops the outdated message', async () => {
    vi.mocked(apiService.listShares)
      .mockResolvedValueOnce([row])
      .mockRejectedValueOnce(new Error())
      .mockRejectedValueOnce(new Error())
      .mockResolvedValue([{ ...row, share_id: 'replacement', visit_count: 40 }])
    vi.mocked(apiService.createShare).mockRejectedValue({ statusCode: 404 })
    renderShares()
    await userEvent.click(await screen.findByText('Renew 30 days'))
    const outdated = 'This share changed. Retry to see the latest links.'
    expect(await screen.findByText(outdated)).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(apiService.listShares).toHaveBeenCalledTimes(3)
    expect(screen.getByText(outdated)).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/Visits 40/)).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(apiService.listShares).toHaveBeenCalledTimes(4)
  })

  it('refreshes to the latest share list after a 404 and copies only the latest token', async () => {
    const latest = {
      ...row,
      share_id: 'replacement',
      share_path: '/shared/replacement',
      expires_at: null,
      is_active: true,
    }
    vi.mocked(apiService.listShares).mockResolvedValueOnce([row]).mockResolvedValueOnce([latest])
    vi.mocked(apiService.disableShare).mockRejectedValue({ statusCode: 404 })
    renderShares()
    await userEvent.click(await screen.findByText('Revoke'))
    await userEvent.click(screen.getByText('Revoke link'))
    expect(await screen.findByRole('alert')).toHaveTextContent('This share changed. The latest status is shown.')
    expect(apiService.listShares).toHaveBeenCalledTimes(2)
    await userEvent.click(screen.getByText('Copy link'))
    expect(await navigator.clipboard.readText()).toBe(location.origin + latest.share_path)
  })

  it('loads the list again from Retry, as many times as it takes', async () => {
    vi.mocked(apiService.listShares)
      .mockRejectedValueOnce(new Error())
      .mockRejectedValueOnce(new Error())
      .mockResolvedValue([row])
    renderShares()
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load shares.')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Optics')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(apiService.listShares).toHaveBeenCalledTimes(3)
  })

  it('reloads on return and keeps the old rows when that reload fails', async () => {
    vi.mocked(apiService.listShares)
      .mockResolvedValueOnce([row])
      .mockRejectedValueOnce(new Error())
      .mockResolvedValue([{ ...row, visit_count: 40 }])
    const { rerender } = renderShares(true)
    await screen.findByText('Optics')
    rerender(<SharesSettings active={false} />)
    expect(screen.queryByText('Optics')).toBeNull()
    rerender(<SharesSettings active />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load shares.')
    expect(screen.getByText('Optics')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/Visits 40/)).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('locks the old rows until the reload settles and ignores a superseded response', async () => {
    let finishStale!: (rows: (typeof row)[]) => void
    let finishLatest!: (rows: (typeof row)[]) => void
    vi.mocked(apiService.listShares)
      .mockResolvedValueOnce([row])
      .mockReturnValueOnce(new Promise((resolve) => (finishStale = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (finishLatest = resolve)))
    const { rerender } = renderShares(true)
    await screen.findByText('Optics')
    for (const active of [false, true, false, true]) rerender(<SharesSettings active={active} />)

    for (const name of ['Copy link', 'Renew 30 days', 'Revoke']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    await act(async () => finishLatest([{ ...row, visit_count: 41 }]))
    await act(async () => finishStale([{ ...row, visit_count: 7 }]))
    expect(screen.getByText(/Visits 41/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeEnabled()
  })

  it('keeps a revoked row gone when the reader leaves and returns while revoking', async () => {
    let finish!: (result: { success: boolean }) => void
    vi.mocked(apiService.disableShare).mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const { rerender } = renderShares(true)
    await userEvent.click(await screen.findByText('Revoke'))
    await userEvent.click(screen.getByText('Revoke link'))
    rerender(<SharesSettings active={false} />)
    rerender(<SharesSettings active />)

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeDisabled()
    expect(apiService.listShares).toHaveBeenCalledTimes(1)
    await act(async () => finish({ success: true }))
    expect(screen.getByText('No shared notes yet')).toBeVisible()
  })

  it('closes the revocation confirmation and clears messages when the reader leaves', async () => {
    const { rerender } = renderShares(true)
    await userEvent.click(await screen.findByText('Copy link'))
    expect(await screen.findByText('Link copied')).toBeVisible()
    await userEvent.click(screen.getByText('Revoke'))
    rerender(<SharesSettings active={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    rerender(<SharesSettings active />)

    expect(await screen.findByText('Optics')).toBeVisible()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('Link copied')).toBeNull()
    expect(apiService.disableShare).not.toHaveBeenCalled()
  })

  it('drops the load failure once a 404 refresh brings the latest list', async () => {
    vi.mocked(apiService.listShares)
      .mockResolvedValueOnce([row])
      .mockRejectedValueOnce(new Error())
      .mockResolvedValue([row])
    vi.mocked(apiService.disableShare).mockRejectedValue({ statusCode: 404 })
    const { rerender } = renderShares(true)
    await screen.findByText('Optics')
    rerender(<SharesSettings active={false} />)
    rerender(<SharesSettings active />)
    expect(await screen.findByText('Could not load shares. Try again in a moment.')).toBeVisible()

    await userEvent.click(screen.getByText('Revoke'))
    await userEvent.click(screen.getByText('Revoke link'))
    expect(await screen.findByText('This share changed. The latest status is shown.')).toBeVisible()
    expect(screen.queryByText('Could not load shares. Try again in a moment.')).toBeNull()
  })

  it('pauses copying the old rows until a failed reload is retried', async () => {
    vi.mocked(apiService.listShares)
      .mockResolvedValueOnce([row])
      .mockRejectedValueOnce(new Error())
      .mockResolvedValue([row])
    const { rerender } = renderShares(true)
    await screen.findByText('Optics')
    rerender(<SharesSettings active={false} />)
    rerender(<SharesSettings active />)
    await screen.findByText('Could not load shares. Try again in a moment.')

    expect(screen.getByRole('button', { name: 'Copy link' })).toBeDisabled()
    expect(screen.getByText('Not verified')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeEnabled()

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Not verified')).toBeNull())
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeEnabled()
  })

  it('keeps the old rows unverified while a retry is in flight', async () => {
    let finish!: (rows: (typeof row)[]) => void
    vi.mocked(apiService.listShares)
      .mockResolvedValueOnce([row])
      .mockRejectedValueOnce(new Error())
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const { rerender } = renderShares(true)
    await screen.findByText('Optics')
    rerender(<SharesSettings active={false} />)
    rerender(<SharesSettings active />)
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('button', { name: 'Loading…' })).toBeDisabled()
    expect(screen.getByText('Not verified')).toBeVisible()
    await act(async () => finish([row]))
    expect(screen.queryByText('Not verified')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('restores only the row the server confirmed when a renewal succeeds on an unverified list', async () => {
    const user = userEvent.setup()
    const other = { ...row, share_id: 'other', title: 'Waves', share_path: '/shared/other' }
    vi.mocked(apiService.listShares).mockResolvedValueOnce([row, other]).mockRejectedValue(new Error())
    vi.mocked(apiService.createShare).mockResolvedValue({ ...row, share_path: '/shared/renewed' })
    const { rerender } = renderShares(true)
    await screen.findByText('Optics')
    rerender(<SharesSettings active={false} />)
    rerender(<SharesSettings active />)
    await screen.findByText('Could not load shares. Try again in a moment.')
    await user.click(screen.getAllByText('Renew 30 days')[0])
    expect(await screen.findByText('Link extended by 30 days')).toBeVisible()

    const [renewedRow, otherRow] = screen.getAllByRole('listitem')
    expect(within(renewedRow).queryByText('Not verified')).toBeNull()
    expect(within(otherRow).getByText('Not verified')).toBeVisible()
    const [renewedCopy, otherCopy] = screen.getAllByRole('button', { name: 'Copy link' })
    expect(otherCopy).toBeDisabled()
    await user.click(renewedCopy)
    expect(await navigator.clipboard.readText()).toBe(location.origin + '/shared/renewed')

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.getAllByText('Not verified')).toHaveLength(2)
  })

  it('explains a changed share with a single retry when its refresh fails', async () => {
    vi.mocked(apiService.listShares).mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error())
    vi.mocked(apiService.disableShare).mockRejectedValue({ statusCode: 404 })
    renderShares()
    await userEvent.click(await screen.findByText('Revoke'))
    await userEvent.click(screen.getByText('Revoke link'))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('This share changed. Retry to see the latest links.')
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByText('Could not load shares. Try again in a moment.')).toBeNull()
  })

  it('calls the list empty only after the current load succeeds', async () => {
    vi.mocked(apiService.listShares).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error()).mockResolvedValue([])
    const { rerender } = renderShares(true)
    await screen.findByText('No shared notes yet')
    rerender(<SharesSettings active={false} />)
    rerender(<SharesSettings active />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load shares.')
    expect(screen.queryByText('No shared notes yet')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(screen.getByText('Loading…')).toBeVisible()
    expect(screen.queryByText('No shared notes yet')).toBeNull()
    expect(await screen.findByText('No shared notes yet')).toBeVisible()
  })

  it('drops the message of an earlier action when the list loads again', async () => {
    let finish!: (updated: typeof row) => void
    vi.mocked(apiService.listShares)
      .mockResolvedValueOnce([row])
      .mockResolvedValue([{ ...row, share_id: 'other', title: 'Waves' }])
    vi.mocked(apiService.createShare).mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const { rerender } = renderShares(true)
    await userEvent.click(await screen.findByText('Renew 30 days'))
    rerender(<SharesSettings active={false} />)
    await act(async () => finish(row))
    rerender(<SharesSettings active />)

    expect(await screen.findByText('Waves')).toBeVisible()
    expect(screen.queryByText('Link extended by 30 days')).toBeNull()
  })

  it('shows a revoked link without an expiry statement', async () => {
    vi.mocked(apiService.listShares).mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error())
    vi.mocked(apiService.createShare).mockRejectedValue({ statusCode: 404 })
    renderShares()
    await userEvent.click(await screen.findByText('Renew 30 days'))

    expect(await screen.findByText('No longer active')).toBeVisible()
    expect(screen.queryByText(/Expire/)).toBeNull()
  })

  it('offers copying for the fixture share on any run date', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime('2100-01-01T00:00:00Z')
    vi.mocked(apiService.listShares).mockResolvedValue([shareRow()])
    renderShares()
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeEnabled()
  })

  it('waits for the first visit before loading', () => {
    renderShares(false)
    expect(apiService.listShares).not.toHaveBeenCalled()
  })
})
