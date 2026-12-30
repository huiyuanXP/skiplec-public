import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { DownloadNoteDialog } from './DownloadNoteDialog'
import type { HtmlNoteView } from './types'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const notes = [
  { id: 'one', title: 'First' },
  { id: 'two', title: 'Second' },
] as HtmlNoteView[]

function setup() {
  const user = userEvent.setup()
  const onClose = vi.fn()
  const attempts: { signal: AbortSignal; finish: (value: boolean) => void }[] = []
  const start = (signal: AbortSignal) => new Promise<boolean>((finish) => attempts.push({ signal, finish }))
  const { unmount } = render(
    <DownloadNoteDialog
      title="First"
      onClose={onClose}
      notes={notes}
      selectedNoteId="one"
      onDownload={(_, signal) => start(signal)}
      onDownloadBatch={(_, __, signal) => start(signal)}
    />,
  )
  const download = screen.getByRole('button', { name: 'Download' })
  const backdrop = screen.getByRole('presentation')
  return { user, onClose, attempts, unmount, download, backdrop }
}

it('focuses the selected format and labels each note in its displayed language', async () => {
  const user = userEvent.setup()
  render(
    <DownloadNoteDialog
      title="笔记"
      onClose={vi.fn()}
      onDownload={vi.fn()}
      notes={[
        { ...notes[0], title: 'note', heading: 'こんにちは' },
        { ...notes[1], title: 'Paper', heading: '한국어' },
        { ...notes[1], id: 'three', title: 'Paper', heading: '中文笔记' },
      ]}
      onDownloadBatch={vi.fn()}
    />,
  )
  expect(screen.getByRole('radio', { checked: true })).toHaveFocus()
  expect(screen.getByText('笔记')).toHaveAttribute('lang', 'zh-CN')
  await user.click(screen.getByRole('checkbox', { name: 'Batch export' }))
  expect(screen.getByText('こんにちは')).toHaveAttribute('lang', 'ja')
  expect(screen.getByText('한국어')).toHaveAttribute('lang', 'ko')
  expect(screen.getByText('中文笔记')).toHaveAttribute('lang', 'zh-CN')
})

describe.each(['single', 'batch'])('%s export', (mode) => {
  it.each(['Cancel export', 'X', 'Escape'])('cancels via %s and keeps the next export independent', async (action) => {
    const { user, onClose, attempts, download, backdrop } = setup()
    const checkbox = (name: string) => screen.getByRole('checkbox', { name })
    const markdown = screen.getByRole('radio', { name: /Markdown/ })
    if (mode === 'batch') {
      for (const name of ['Batch export', 'First', 'Second', 'Copyright mode']) await user.click(checkbox(name))
    } else {
      await user.click(markdown)
    }
    await user.click(download)
    expect(screen.getByRole('button', { name: 'Downloading…' })).toBeDisabled()
    const cancel = screen.getByRole('button', { name: 'Cancel export' })
    const close = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()
    await user.click(backdrop)
    expect(cancel).toHaveFocus()
    expect(attempts[0].signal.aborted).toBe(false)
    if (action === 'Escape') await user.keyboard('{Escape}')
    else await user.click(action === 'X' ? close : cancel)
    expect(attempts[0].signal.aborted).toBe(true)
    expect(download).toHaveFocus()
    if (mode === 'batch') {
      expect(checkbox('Batch export')).toBeChecked()
      expect(checkbox('First')).not.toBeChecked()
      expect(checkbox('Second')).toBeChecked()
      expect(checkbox('Copyright mode')).toBeChecked()
    } else {
      expect(markdown).toBeChecked()
    }

    await user.click(download)
    await act(async () => attempts[0].finish(true))
    expect(onClose).not.toHaveBeenCalled()
    expect(attempts[1].signal.aborted).toBe(false)
    expect(download).toBeDisabled()
    await act(async () => attempts[1].finish(false))
    expect(download).toHaveFocus()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('aborts on unmount', async () => {
    const { user, attempts, download, unmount, onClose } = setup()
    if (mode === 'batch') await user.click(screen.getByRole('checkbox', { name: 'Batch export' }))
    await user.click(download)
    unmount()
    expect(attempts[0].signal.aborted).toBe(true)
    await act(async () => attempts[0].finish(true))
    expect(onClose).not.toHaveBeenCalled()
  })
})

it.each(['Cancel', 'Close', 'Escape', 'backdrop'])('closes via %s while idle', async (action) => {
  const { user, onClose, backdrop } = setup()
  if (action === 'Escape') await user.keyboard('{Escape}')
  else await user.click(action === 'backdrop' ? backdrop : screen.getByRole('button', { name: action }))
  expect(onClose).toHaveBeenCalledTimes(1)
})
