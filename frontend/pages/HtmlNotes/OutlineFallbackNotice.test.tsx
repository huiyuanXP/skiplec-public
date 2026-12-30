import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import en from '../../public/locales/en/translation.json'
import zh from '../../public/locales/zh/translation.json'
import { OutlineFallbackNotice } from './OutlineFallbackNotice'

const state = vi.hoisted(() => ({ dictionary: {} as Record<string, string> }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      (state.dictionary[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? '')),
  }),
}))

describe('OutlineFallbackNotice', () => {
  beforeEach(() => {
    state.dictionary = en
  })

  it.each([
    [en, 'The model returned an invalid outline, so this outline was split by pages.'],
    [zh, '模型返回的大纲无效，因此这份大纲已按页数切分。'],
  ])('states the reason and page split in the current language', (dictionary, text) => {
    state.dictionary = dictionary as Record<string, string>
    render(
      <OutlineFallbackNotice fallback={{ reason: 'invalid_reply', split_by: 'pages' }} />,
    )
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('names recording-duration splitting and no-usable-chapters reason', () => {
    render(
      <OutlineFallbackNotice fallback={{ reason: 'no_usable_chapters', split_by: 'duration' }} />,
    )
    expect(
      screen.getByText(
        'The model returned an outline with no usable chapters, so this outline was split by recording duration (15-minute chapters).',
      ),
    ).toBeInTheDocument()
  })

  it('retries from the review and locks the button while running', async () => {
    const onRetry = vi.fn()
    const { rerender } = render(
      <OutlineFallbackNotice
        fallback={{ reason: 'invalid_reply', split_by: 'pages' }}
        onRetry={onRetry}
      />,
    )
    const button = screen.getByRole('button', { name: 'Retry with the model' })
    await userEvent.click(button)
    expect(onRetry).toHaveBeenCalledTimes(1)

    rerender(
      <OutlineFallbackNotice
        fallback={{ reason: 'invalid_reply', split_by: 'pages' }}
        onRetry={onRetry}
        retrying
      />,
    )
    expect(screen.getByRole('button', { name: 'Generating the outline with the model…' })).toBeDisabled()
    expect(screen.getByText('Retrying replaces the current outline and your edits.')).toBeInTheDocument()
  })

  it('explains that the current outline and edits are kept when a retry fails again', () => {
    const { rerender } = render(
      <OutlineFallbackNotice
        fallback={{ reason: 'invalid_reply', split_by: 'pages' }}
        onRetry={vi.fn()}
        errorCode="outline_fallback"
        error="The model still could not produce a usable outline; the current outline is kept."
      />,
    )
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('The model still could not produce a usable outline.')
    expect(alert).toHaveTextContent('The current outline and your changes are kept.')
    expect(alert).not.toHaveTextContent('current outline is kept')

    state.dictionary = zh
    rerender(
      <OutlineFallbackNotice
        fallback={{ reason: 'invalid_reply', split_by: 'pages' }}
        onRetry={vi.fn()}
        error="Transcription is not set up. Choose a connection and model in Settings → Models → Transcription."
      />,
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
      '录音转写尚未设置。请在 设置 → 模型 → 录音转写 中选择连接和模型。',
    )
    expect(screen.getByRole('alert')).toHaveTextContent('当前大纲和你的修改已保留。')
  })

  it('keeps the retry advice and shows the outline retention message only once', () => {
    state.dictionary = zh
    render(
      <OutlineFallbackNotice
        fallback={{ reason: 'invalid_reply', split_by: 'pages' }}
        error="The model still could not produce a usable outline; the current outline is kept."
      />,
    )
    expect(screen.getByRole('alert').textContent).toBe('模型仍未生成可用大纲。请重试或选择其他模型。当前大纲和你的修改已保留。')
  })

  it('translates the known retry failures and omits the kept sentence when the task closed', () => {
    state.dictionary = zh
    const { rerender } = render(
      <OutlineFallbackNotice
        fallback={{ reason: 'invalid_reply', split_by: 'pages' }}
        onRetry={vi.fn()}
        error="Failed to save the new outline."
      />,
    )
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('保存新大纲失败。')
    expect(alert).toHaveTextContent('当前大纲和你的修改已保留。')

    rerender(
      <OutlineFallbackNotice
        fallback={{ reason: 'invalid_reply', split_by: 'pages' }}
        onRetry={vi.fn()}
        error="Task was already resumed, cancelled or deleted"
        errorCode="task_closed"
      />,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('任务已被提交、取消或删除。')
    expect(screen.getByRole('alert')).not.toHaveTextContent('当前大纲和你的修改已保留。')
  })

  it('opens outline regeneration from the note page', async () => {
    const onRegenerate = vi.fn()
    render(
      <OutlineFallbackNotice
        fallback={{ reason: 'no_usable_chapters', split_by: 'pages' }}
        onRegenerate={onRegenerate}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Retry with the model' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Regenerate outline' }))
    expect(onRegenerate).toHaveBeenCalledTimes(1)
  })
})
