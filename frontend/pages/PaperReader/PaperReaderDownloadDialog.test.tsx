import { I18nextProvider } from 'react-i18next'
import { createLocaleI18n, errorCases } from '@/test/localeI18n'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { PaperReaderDownloadDialog } from './PaperReaderDownloadDialog'

function renderDialog(language: 'en' | 'zh', error: string | null = null, isExporting = false) {
  const onDownload = vi.fn()
  const onClose = vi.fn()
  render(
    <I18nextProvider i18n={createLocaleI18n(language)}>
      <PaperReaderDownloadDialog
        isOpen
        title="A Paper"
        isExporting={isExporting}
        error={error}
        onClose={onClose}
        onDownload={onDownload}
      />
    </I18nextProvider>,
  )
  return { onDownload, onClose }
}

describe('PaperReaderDownloadDialog', () => {
  it('labels paper export options and buttons in Chinese', () => {
    renderDialog('zh')
    expect(screen.getByRole('dialog', { name: '下载论文' })).toBeVisible()
    expect(screen.getByText('A Paper')).toHaveAttribute('lang', 'en')
    expect(screen.getByRole('group', { name: '语言' })).toBeVisible()
    expect(screen.getByRole('button', { name: '原文', pressed: true })).toBeVisible()
    expect(screen.getByRole('button', { name: '译文', pressed: true })).toBeVisible()
    expect(screen.getByRole('group', { name: '格式' })).toBeVisible()
    expect(screen.getByRole('button', { name: '取消' })).toBeVisible()
    expect(screen.getByRole('button', { name: '下载' })).toBeEnabled()
  })

  it.each(errorCases)('shows download errors in Chinese for %s', (message, expected) => {
    renderDialog('zh', message)
    expect(screen.getByText(`导出论文失败。${expected}`)).toBeInTheDocument()
  })

  it('accepts Escape and backdrop dismissal before exporting', async () => {
    const { onClose } = renderDialog('en')
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('presentation'))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('locks the selection, download and dismissal during export', async () => {
    const { onClose } = renderDialog('en', null, true)
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('presentation'))
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('requires at least one language and one format', async () => {
    renderDialog('en')
    const download = screen.getByRole('button', { name: 'Download' })
    await userEvent.click(screen.getByRole('button', { name: 'Original language' }))
    await userEvent.click(screen.getByRole('button', { name: 'Translation language' }))
    expect(download).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Original language' }))
    expect(download).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: 'Markdown' }))
    expect(download).toBeDisabled()
  })

  it('defaults to bilingual Markdown export', async () => {
    const user = userEvent.setup()
    const { onDownload } = renderDialog('en')

    await user.click(screen.getByRole('button', { name: 'Download' }))

    expect(onDownload).toHaveBeenCalledWith({ languageMode: 'both', formats: ['markdown'] })
  })

  it('returns translation-only multi-format selections', async () => {
    const user = userEvent.setup()
    const { onDownload } = renderDialog('en')

    await user.click(screen.getByRole('button', { name: 'Original language' }))
    await user.click(screen.getByRole('button', { name: 'Markdown' }))
    await user.click(screen.getByRole('button', { name: 'HTML' }))
    await user.click(screen.getByRole('button', { name: 'PDF' }))
    await user.click(screen.getByRole('button', { name: 'Download' }))

    expect(onDownload).toHaveBeenCalledWith({ languageMode: 'translation', formats: ['html', 'pdf'] })
  })
})
