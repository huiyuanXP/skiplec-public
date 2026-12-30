import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { initReactI18next } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '@/test/localeI18n'
import { ScreenshotFailureNotice } from './ScreenshotFailureNotice'

const i18n = createLocaleI18n('en', initReactI18next)

describe.each(['en', 'zh'] as const)('ScreenshotFailureNotice in %s', (language) => {
  const zh = language === 'zh'
  it.each([
    {
      failure: { reason: 'incomplete', readable_seconds: 12.95, expected_seconds: 60.001 },
      reason: zh
        ? '录屏不完整，61 秒中只能读取 12 秒，因此笔记没有录屏截图。'
        : 'The recording is incomplete, with only 12 of 61 seconds readable, so this note has no recording screenshots.',
      replace: true,
    },
    {
      failure: { reason: 'unreadable', readable_seconds: null, expected_seconds: null },
      reason: zh
        ? '无法读取录屏的画面，因此笔记没有录屏截图。'
        : 'The video in the recording could not be read, so this note has no recording screenshots.',
      replace: true,
    },
    {
      failure: { reason: 'failed', readable_seconds: null, expected_seconds: null },
      reason: zh
        ? '提取录屏截图失败，因此笔记没有录屏截图。'
        : 'Taking screenshots from the recording failed, so this note has no recording screenshots.',
      replace: false,
    },
  ] as const)('explains $failure.reason and offers the matching action', async ({ failure, reason, replace }) => {
    await i18n.changeLanguage(language)
    const onOpenMaterials = vi.fn()
    const onRegenerate = vi.fn()
    render(
      <ScreenshotFailureNotice
        failure={failure}
        onOpenMaterials={onOpenMaterials}
        onRegenerate={onRegenerate}
      />,
    )
    const notice = screen.getByRole('region', { name: zh ? '缺少录屏截图' : 'Recording screenshots are missing' })
    const reassurance = zh ? '笔记的其他内容可照常使用。' : 'Everything else in the note works as usual.'
    expect(within(notice).getByText(`${reason}${zh ? '' : ' '}${reassurance}`)).toBeInTheDocument()
    const replaceStep = zh
      ? '如需补上，请在来源材料中换成能正常播放的录屏，再重新生成笔记。'
      : 'To add them, replace the recording in Source materials with a file that plays normally, then regenerate the note.'
    const retryStep = zh ? '如需补上，请重新生成录屏截图。' : 'To add them, regenerate the recording screenshots.'
    expect(within(notice).getByText(replace ? replaceStep : retryStep)).toBeInTheDocument()
    const button = within(notice).getByRole('button')
    const open = zh ? '打开来源材料' : 'Open source materials'
    const retry = zh ? '重新生成截图' : 'Regenerate screenshots'
    expect(button).toHaveAttribute('data-tooltip')
    expect(button).toHaveAccessibleName(replace ? open : retry)
    await userEvent.click(button)
    expect(onOpenMaterials).toHaveBeenCalledTimes(replace ? 1 : 0)
    expect(onRegenerate).toHaveBeenCalledTimes(replace ? 0 : 1)
  })
})
