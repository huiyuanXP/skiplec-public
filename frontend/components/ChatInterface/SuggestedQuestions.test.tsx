import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const notifications = vi.hoisted(() => ({
  notifySuccess: vi.fn(),
}))

const api = vi.hoisted(() => ({
  getSuggestedPrompts: vi.fn(),
  saveSuggestedPrompts: vi.fn(),
}))

vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options[name] ?? '')) : key,
  }),
}))
vi.mock('../NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: notifications.notifySuccess, notifyError: vi.fn() }),
}))

import { resetSuggestedPromptsStore } from '../../hooks/useSuggestedPrompts'
import { SuggestedQuestions } from './SuggestedQuestions'

async function renderQuestions(
  preferences: { fromChapters: boolean; prompts: Array<{ id: string; text: string }> },
  markdown?: string,
  options: { canSend?: boolean } = {},
) {
  api.getSuggestedPrompts.mockResolvedValue({
    preferences: { version: 1, from_chapters: preferences.fromChapters, prompts: preferences.prompts },
    base_version: 5,
  })
  const onSend = vi.fn()
  const onOpenSettings = vi.fn()
  const view = render(
    <SuggestedQuestions
      documentMarkdown={markdown}
      canSend={options.canSend ?? true}
      onSend={onSend}
      onOpenSettings={onOpenSettings}
    />,
  )
  await act(async () => {})
  return { ...view, onSend, onOpenSettings }
}

const markdown = '# Note\n## 搜索\n## 排序\n## 最短路径\n## 索引'

describe('SuggestedQuestions', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    resetSuggestedPromptsStore('alice')
    api.saveSuggestedPrompts.mockImplementation(async ({ base_version, ...preferences }) => ({
      preferences, base_version: base_version + 1,
    }))
  })

  it('shows custom questions first, then at most three chapter questions, and sends the clicked text', async () => {
    const user = userEvent.setup()
    const long = '请把这一整篇内容用高中生也能听懂的话再讲一遍，并补充一个生活里的例子'
    const { onSend } = await renderQuestions({ fromChapters: true, prompts: [{ id: 'c1', text: long }] }, markdown)
    const group = screen.getByRole('group', { name: 'Suggested questions' })
    const buttons = within(group).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual([
      long,
      'Explain “搜索” with an example',
      'Why is “排序” important?',
      'Quiz me on “最短路径” with two questions',
    ])
    expect(buttons[0]).toHaveAttribute('aria-label', long)
    expect(buttons[0].querySelector('span')).toHaveClass('truncate')
    expect(buttons[0].querySelector('span')).toHaveAttribute('lang', 'zh-CN')

    await user.click(buttons[1])
    expect(onSend).toHaveBeenCalledWith('Explain “搜索” with an example')
  })

  it('takes no space when there are neither custom questions nor chapters to suggest from', async () => {
    const { container, unmount } = await renderQuestions({ fromChapters: false, prompts: [] }, markdown)
    expect(container).toBeEmptyDOMElement()
    unmount()
    resetSuggestedPromptsStore('alice')

    const second = await renderQuestions({ fromChapters: true, prompts: [] }, '# Only a title')
    expect(second.container).toBeEmptyDOMElement()
  })

  it('hides chapter questions when switched off, notifies with Undo, and opens settings from the menu', async () => {
    const user = userEvent.setup()
    const { onOpenSettings } = await renderQuestions(
      { fromChapters: true, prompts: [{ id: 'c1', text: 'Mine' }] },
      markdown,
    )
    await user.click(screen.getByRole('button', { name: 'Suggested question settings' }))
    const checkbox = screen.getByRole('menuitemcheckbox', { name: 'Suggest from chapters' })
    expect(checkbox).toHaveAttribute('aria-checked', 'true')
    await user.click(checkbox)

    expect(api.saveSuggestedPrompts.mock.calls[0][0]).toMatchObject({ from_chapters: false })
    expect(screen.queryByRole('button', { name: 'Explain “搜索” with an example' })).toBeNull()
    expect(notifications.notifySuccess).toHaveBeenCalledWith(
      'Automatic questions turned off',
      '',
      true,
      expect.objectContaining({ label: 'Undo' }),
    )
    const action = notifications.notifySuccess.mock.calls[0][3] as { onClick: () => void }
    await act(async () => action.onClick())
    expect(api.saveSuggestedPrompts.mock.calls[1][0]).toMatchObject({ from_chapters: true })
    expect(screen.getByRole('button', { name: 'Explain “搜索” with an example' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Suggested question settings' }))
    await user.click(screen.getByRole('menuitem', { name: 'Customize…' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('turns off automatic questions in one click and leaves custom questions visible', async () => {
    const user = userEvent.setup()
    await renderQuestions({ fromChapters: true, prompts: [{ id: 'q1', text: 'Mine' }] }, markdown)
    const close = screen.getByRole('button', { name: 'Turn off automatic questions' })
    expect(close).toHaveAttribute('data-tooltip')
    await user.click(close)
    expect(screen.getByRole('button', { name: 'Mine' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Turn off automatic questions' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Explain “搜索” with an example' })).toBeNull()
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(screen.getByRole('button', { name: 'Explain “搜索” with an example' })).toBeVisible()
  })

  it('shows the reason and retries a failed undo with no questions left', async () => {
    const user = userEvent.setup()
    const { container } = await renderQuestions({ fromChapters: true, prompts: [] }, markdown)
    await user.click(screen.getByRole('button', { name: 'Suggested question settings' }))
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Suggest from chapters' }))
    expect(container).toBeEmptyDOMElement()
    api.getSuggestedPrompts.mockResolvedValue({
      preferences: { version: 1, from_chapters: false, prompts: [] }, base_version: 6,
    })
    api.saveSuggestedPrompts.mockRejectedValueOnce(Object.assign(new Error('offline'), { statusCode: 503 }))
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('offline')
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(api.saveSuggestedPrompts.mock.calls[2][0]).toMatchObject({ base_version: 6, from_chapters: true })
    expect(screen.getByRole('button', { name: 'Explain “搜索” with an example' })).toBeVisible()
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
  })

  it('offers undo only after retrying a failed chapter toggle successfully', async () => {
    const user = userEvent.setup()
    api.saveSuggestedPrompts.mockRejectedValueOnce(Object.assign(new Error('offline'), { statusCode: 503 }))
    await renderQuestions({ fromChapters: true, prompts: [] }, markdown)
    await user.click(screen.getByRole('button', { name: 'Turn off automatic questions' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Failed to save suggested questions.')
    expect(alert).toHaveTextContent('offline')
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(api.saveSuggestedPrompts.mock.calls[1][0]).toMatchObject({ from_chapters: false })
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(1)
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(api.saveSuggestedPrompts.mock.calls[2][0]).toMatchObject({ from_chapters: true })
    expect(screen.getByRole('button', { name: 'Explain “搜索” with an example' })).toBeVisible()
  })

  it('keeps the settings entry reachable while preferences cannot be read', async () => {
    const user = userEvent.setup()
    api.getSuggestedPrompts.mockRejectedValueOnce(new Error('offline'))
    const { onOpenSettings } = await renderQuestions({ fromChapters: true, prompts: [] }, markdown)
    await user.click(screen.getByRole('button', { name: 'Suggested question settings' }))
    expect(screen.getByRole('menuitemcheckbox', { name: 'Suggest from chapters' })).toBeDisabled()
    await user.click(screen.getByRole('menuitem', { name: 'Customize…' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('disables suggestions until a message can be sent', async () => {
    await renderQuestions({ fromChapters: true, prompts: [{ id: 'c1', text: 'Mine' }] }, undefined, { canSend: false })
    expect(screen.queryByRole('button', { name: 'Turn off automatic questions' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Mine' })).toBeDisabled()
  })
})
