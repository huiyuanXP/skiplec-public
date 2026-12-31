import { createLocaleI18n } from '@/test/localeI18n'
import { isInaccessible, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, expect, it, vi } from 'vitest'
import type { NoteFile } from '../types'
import { NewNoteDialog } from './NewNoteDialog'

const catalog = {
  status: 'ready' as const,
  error: null,
  refresh: async () => undefined,
  sources: [
    {
      source: 'local',
      provider_id: 'pi',
      endpoint_id: 'local',
      label: '内置',
      kind: 'endpoint' as const,
      driver: 'openai_chat',
      is_default: true,
      usable: true,
      code: '',
      reason: '',
      models: [{ id: 'gpt-4', label: 'GPT-4', thinking_options: [], blocked: {} }],
    },
  ],
}
const defaults = {
  defaults: {
    note_generation: { endpoint_id: 'local', model: 'gpt-4', source: 'saved', invalidated: null },
  },
  saveDefault: vi.fn(),
}

vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return true
  },
  useAuth: () => ({ isAdmin: false, user: { username: 'testuser' } }),
}))
vi.mock('../contexts/TokenContext', () => ({
  useToken: () => ({ balance: 1000, refreshBalance: vi.fn() }),
}))
vi.mock('../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalog,
  useOptionalModelCatalog: () => catalog,
}))
vi.mock('../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => defaults,
  useModelDefaults: () => defaults,
}))
const transcription = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('../services/api', () => ({
  apiService: {
    getTranscriptionSettings: () => transcription.get(),
  },
}))
vi.mock('../lib/noteFilePreview', () => ({
  // Exercise both the recording fallback and the slide image's alternative text.
  loadNoteFilePreview: async (file: NoteFile) => file.type === 'slides' ? 'blob:preview' : null,
}))

const allowed = /\b(?:PDF|SRT|VTT|TXT|GPT-4|English|Español|Français|Deutsch)\b|录屏\.mp4|讲义\.pdf|生成后会自动用 GPT-4（内置，按 API 用量计费）整理知识点建议。/g

function expectChineseCopy(dialog: HTMLElement) {
  const leftovers: string[] = []
  for (const element of [dialog, ...dialog.querySelectorAll('*')]) {
    const values = ['aria-label', 'title', 'placeholder', 'alt'].map((key) => element.getAttribute(key))
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && !isInaccessible(element)) values.push(node.textContent)
    }
    for (const value of values) {
      if (value && /[a-z]/i.test(value.replace(allowed, ''))) leftovers.push(value)
    }
  }
  expect(leftovers).toEqual([])
}

beforeEach(() => {
  localStorage.clear()
  transcription.get.mockReset().mockResolvedValue({ settings: null, issue: null })
})

it('uses Chinese when the transcription settings check fails and keeps the recording', async () => {
  transcription.get.mockRejectedValueOnce(new Error('offline'))
  const user = userEvent.setup()
  const i18n = createLocaleI18n('zh')
  render(
    <I18nextProvider i18n={i18n}>
      <NewNoteDialog isOpen onClose={vi.fn()} onSubmit={vi.fn()} />
    </I18nextProvider>,
  )
  const dialog = screen.getByRole('dialog', { name: '创建新笔记' })
  const ui = within(dialog)
  const alert = await ui.findByRole('alert')
  expect(alert).toHaveTextContent('没能读取转写设置')
  expect(within(alert).getByRole('button', { name: '重试' })).toBeVisible()
  await user.upload(ui.getByLabelText('上传音频或视频文件'), new File(['video'], '录屏.mp4', { type: 'video/mp4' }))
  expect(ui.getByText('录屏.mp4')).toBeVisible()
  expect(ui.getByRole('button', { name: '生成笔记' })).toBeDisabled()
  expectChineseCopy(dialog)
})

it('uses Chinese for new note sources, previews, language choices and model controls', async () => {
  const user = userEvent.setup()
  const i18n = createLocaleI18n('zh')
  render(
    <I18nextProvider i18n={i18n}>
      <NewNoteDialog isOpen onClose={vi.fn()} onSubmit={vi.fn()} />
    </I18nextProvider>,
  )
  const dialog = screen.getByRole('dialog', { name: '创建新笔记' })
  const ui = within(dialog)
  expect(ui.getByText('支持音频或视频，字幕可选（SRT、VTT 或 TXT）。')).toBeVisible()
  expectChineseCopy(dialog)
  await user.upload(ui.getByLabelText('上传音频或视频文件'), new File(['video'], '录屏.mp4', { type: 'video/mp4' }))
  await user.upload(ui.getByLabelText('上传课件（PDF）'), new File(['slides'], '讲义.pdf', { type: 'application/pdf' }))

  for (const name of ['使用转写文本', '使用录屏截图', '使用幻灯片截图']) {
    expect(ui.getByRole('checkbox', { name })).toBeVisible()
  }
  await waitFor(() => {
    const selectors = ui.getAllByRole('button', { name: 'GPT-4 · 内置' })
    expect(selectors).toHaveLength(3)
    for (const selector of selectors) expect(selector).toHaveTextContent('GPT-4')
  })
  expect(await ui.findByRole('img', { name: '讲义.pdf 预览' })).toBeVisible()
  const language = ui.getByRole('combobox', { name: '输出语言' })
  await user.selectOptions(language, '英语（English）')
  expect(language).toHaveDisplayValue('英语（English）')
  expectChineseCopy(dialog)
})
