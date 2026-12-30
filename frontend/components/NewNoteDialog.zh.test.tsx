import { createLocaleI18n } from '@/test/localeI18n'
import { isInaccessible, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, expect, it, vi } from 'vitest'
import type { NoteFile } from '../types'
import { NewNoteDialog } from './NewNoteDialog'

const model = { id: 'gpt-4', name: 'GPT-4', endpoint_id: 'local' }
const endpoint = { endpoint_id: model.endpoint_id, display_name: '内置' }

vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return true
  },
}))
vi.mock('../contexts/TokenContext', () => ({
  useToken: () => ({ balance: 1000, refreshBalance: vi.fn() }),
}))
vi.mock('../contexts/ModelDefaultsContext', () => ({ useOptionalModelDefaults: () => null }))
vi.mock('../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({ configStatus: 'ready', activeEndpoint: endpoint, endpoints: [endpoint], chatModels: [model] }),
}))
const transcription = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('../services/api', () => ({
  apiService: {
    getAvailableModels: async () => ({
      note_generation: [model],
      slide_parsing: [model],
      lecture_parsing: [model],
    }),
    getTranscriptionSettings: () => transcription.get(),
  },
}))
vi.mock('../lib/noteFilePreview', () => ({
  // Exercise both the recording fallback and the slide image's alternative text.
  loadNoteFilePreview: async (file: NoteFile) => file.type === 'slides' ? 'blob:preview' : null,
}))

const allowed = /\b(?:PDF|SRT|VTT|TXT|GPT-4|English|Español|Français|Deutsch)\b|录屏\.mp4|讲义\.pdf/g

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
  await user.upload(ui.getByLabelText('上传演示文稿'), new File(['slides'], '讲义.pdf', { type: 'application/pdf' }))

  for (const name of ['使用转写文本', '使用录屏截图', '使用幻灯片截图']) {
    expect(ui.getByRole('checkbox', { name })).toBeVisible()
  }
  await waitFor(() => {
    for (const name of ['笔记生成模型', '幻灯片解析模型', '录屏解析模型']) {
      expect(ui.getByRole('button', { name })).toHaveTextContent(model.name)
    }
  })
  expect(await ui.findByRole('img', { name: '讲义.pdf 预览' })).toBeVisible()
  const language = ui.getByRole('combobox', { name: '输出语言' })
  await user.selectOptions(language, '英语（English）')
  expect(language).toHaveDisplayValue('英语（English）')
  expectChineseCopy(dialog)
})
