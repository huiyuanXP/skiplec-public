import { createLocaleI18n, fetchError } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ApiError, apiService } from '@/services/api'
import { ShareNoteDialog } from './ShareNoteDialog'

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => { await i18n.changeLanguage('en') })
vi.mock('@/lib/errors', () => ({ captureError: vi.fn() }))

const share = {
  task_id: 'lecture',
  title: 'Optics',
  share_id: 'current',
  share_path: '/shared/current',
  is_active: true,
  is_revoked: false,
  created_at: '2026-01-01',
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  visit_count: 8,
  last_visited_at: null,
}

beforeEach(() => {
  vi.spyOn(apiService, 'getShareStatus').mockResolvedValue(share)
  vi.spyOn(apiService, 'createShare').mockResolvedValue(share)
  vi.spyOn(apiService, 'disableShare').mockResolvedValue({ success: true })
})
afterEach(() => vi.restoreAllMocks())

function renderDialog() {
  const user = userEvent.setup()
  const onClose = vi.fn()
  render(
    <ShareNoteDialog
      isOpen
      selectedNote={{
        id: 'id',
        taskId: 'lecture',
        fileName: 'Optics.md',
        noteType: 'markdown',
        title: 'Optics',
        htmlContent: '',
        createdAt: new Date(),
      }}
      onClose={onClose}
    />,
  )
  return { user, onClose }
}

async function openDialog() {
  const rendered = renderDialog()
  await screen.findByText('Extend link')
  return rendered
}

it('explains visitor access and labels sharing actions in Chinese', async () => {
  await i18n.changeLanguage('zh')
  renderDialog()
  expect(screen.getByRole('dialog', { name: '分享笔记' })).toBeVisible()
  expect(await screen.findByText('访客可阅读笔记。对话、PDF、图片和视频引用需登录后查看。')).toBeVisible()
  expect(await screen.findByRole('button', { name: '续期' })).toBeEnabled()
  expect(screen.getByRole('button', { name: '复制链接' })).toBeVisible()
  expect(screen.getByRole('button', { name: '停止分享' })).toBeVisible()
})

it('extends the displayed token for the selected duration', async () => {
  const { user } = await openDialog()
  expect(screen.getByRole('button', { name: '7 days', pressed: true })).toBeVisible()
  await user.click(screen.getByRole('button', { name: '30 days' }))
  expect(screen.getByRole('button', { name: '30 days', pressed: true })).toBeVisible()
  await user.click(screen.getByText('Extend link'))
  expect(apiService.createShare).toHaveBeenCalledWith('lecture', 30, 'current')
})

it('cancels without revoking and only revokes the displayed token on confirmation', async () => {
  const { user } = await openDialog()
  await user.click(screen.getByText('Disable share'))
  await user.click(screen.getByText('Cancel'))
  expect(apiService.disableShare).not.toHaveBeenCalled()
  await user.click(screen.getByText('Disable share'))
  await user.click(screen.getByText('Revoke link'))
  expect(apiService.disableShare).toHaveBeenCalledWith('lecture', 'current')
  expect(await screen.findByText('Create share link')).toBeVisible()
})

it('Escape dismisses only the confirmation', async () => {
  const { user, onClose } = await openDialog()
  await user.click(screen.getByText('Disable share'))
  await user.keyboard('{Escape}')
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.queryByText('Revoke link')).toBeNull()
  expect(screen.getByRole('button', { name: 'Disable share' })).toHaveFocus()
  await user.keyboard('{Escape}')
  expect(onClose).toHaveBeenCalledOnce()
})

it('closes on Escape while the share status loads', async () => {
  vi.mocked(apiService.getShareStatus).mockReturnValue(new Promise(() => {}))
  const { onClose } = renderDialog()
  await userEvent.keyboard('{Escape}')
  expect(onClose).toHaveBeenCalledOnce()
})

it('Escape leaves both dialogs open while revoking', async () => {
  let finish!: (result: { success: boolean }) => void
  vi.mocked(apiService.disableShare).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve
    }),
  )
  const { user, onClose } = await openDialog()
  await user.click(screen.getByText('Disable share'))
  await user.click(screen.getByText('Revoke link'))
  await user.keyboard('{Escape}')
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getAllByRole('dialog')).toHaveLength(2)
  await act(async () => finish({ success: true }))
  expect(screen.getByText('Create share link')).toBeVisible()
})

it('refreshes a revoked link on 404 without publishing again', async () => {
  const { user } = await openDialog()
  vi.mocked(apiService.createShare).mockRejectedValueOnce(new ApiError('missing', 404, 'Not Found'))
  vi.mocked(apiService.getShareStatus).mockResolvedValueOnce({ ...share, is_revoked: true, is_active: false })
  await user.click(screen.getByText('Extend link'))
  expect(apiService.getShareStatus).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('alert')).toHaveTextContent('This share changed')
  expect(screen.getByText('Create share link')).toBeVisible()
  expect(apiService.createShare).toHaveBeenCalledOnce()
})

it('excludes the public URL from autocapture', async () => {
  await openDialog()
  expect(screen.getByText(/shared\/current/)).toHaveClass('ph-no-capture')
})

it('shows a permanent link as never expiring without duration or extension controls', async () => {
  vi.spyOn(apiService, 'getShareStatus').mockResolvedValue({ ...share, expires_at: null })
  renderDialog()
  expect(await screen.findByText('Never expires')).toBeVisible()
  expect(screen.queryByText('Extend link')).toBeNull()
  expect(screen.queryByText('Share duration')).toBeNull()
  expect(screen.queryByRole('group', { name: 'Share duration' })).toBeNull()
  expect(screen.queryByText('manually')).toBeNull()
  expect(screen.getByText('Copy link')).toBeEnabled()
  expect(screen.getByText('Disable share')).toBeVisible()
})

it('refuses to copy once the open dialog passes the link expiry time', async () => {
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  vi.spyOn(apiService, 'getShareStatus').mockResolvedValue({ ...share, expires_at: expiresAt })
  const { user } = renderDialog()
  await screen.findByText('Extend link')
  const writeText = vi.spyOn(navigator.clipboard, 'writeText')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date(expiresAt).getTime() + 1)
  await user.click(screen.getByText('Copy link'))
  expect(writeText).not.toHaveBeenCalled()
  expect(await screen.findByRole('alert')).toHaveTextContent('This share is no longer active.')
  expect(screen.getByText('Copy link')).toBeDisabled()
  clock.mockRestore()
})

it.each([
  fetchError,
  ['storage: response lost', 'storage: response lost'],
])('explains a share status failure: %s', async (message, expected) => {
  await i18n.changeLanguage('zh')
  vi.mocked(apiService.getShareStatus).mockRejectedValueOnce(new Error(message))
  renderDialog()
  expect(await screen.findByRole('alert')).toHaveTextContent('无法加载分享信息。' + expected)
})

it.each([
  ['创建分享链接', '创建分享链接失败。'],
  ['续期', '续期失败。'],
  ['停止分享', '撤销分享链接失败。'],
  ['复制链接', '复制分享链接失败。'],
])('keeps the cause of a failed %s action', async (button, action) => {
  await i18n.changeLanguage('zh')
  if (button === '创建分享链接') vi.mocked(apiService.getShareStatus).mockResolvedValueOnce({ ...share, is_revoked: true })
  const { user } = renderDialog()
  const cause = new Error('Failed to fetch')
  vi.mocked(apiService.createShare).mockRejectedValueOnce(cause)
  vi.mocked(apiService.disableShare).mockRejectedValueOnce(cause)
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(cause)
  await user.click(await screen.findByText(button))
  if (button === '停止分享') await user.click(screen.getByText('撤销链接'))
  expect(await screen.findByRole('alert')).toHaveTextContent(action + fetchError[1])
})

it('offers creation until a link exists, then copies the active link', async () => {
  vi.mocked(apiService.getShareStatus).mockResolvedValueOnce({ ...share, is_revoked: true })
  const { user } = renderDialog()
  const create = await screen.findByRole('button', { name: 'Create share link' })
  expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '1 day' }))
  await user.click(create)
  expect(apiService.createShare).toHaveBeenCalledWith('lecture', 1, undefined)
  expect(screen.queryByRole('button', { name: 'Create share link' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Extend link' })).toBeEnabled()
  const copy = screen.getByRole('button', { name: 'Copy link' })
  await user.click(copy)
  expect(await navigator.clipboard.readText()).toBe(window.location.origin + share.share_path)
  expect(copy).toHaveAccessibleName('Copied')
})

it('retries a failed lookup before offering a sharing action', async () => {
  vi.mocked(apiService.getShareStatus).mockRejectedValueOnce(new Error('offline'))
  const { user } = renderDialog()
  await screen.findByRole('alert')
  expect(screen.queryByRole('button', { name: 'Create share link' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('button', { name: 'Copy link' })).toBeEnabled()
})
