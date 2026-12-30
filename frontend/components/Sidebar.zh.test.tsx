import { createLocaleI18n } from '@/test/localeI18n'
import { render, screen } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import type { GeneratingNote } from '../types'
import { Sidebar } from './Sidebar'

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { username: 'u' }, logout: vi.fn() }) }))
vi.mock('../contexts/TokenContext', () => ({ useToken: () => ({ balance: 1 }) }))
vi.mock('./NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }),
}))

describe('Sidebar - Chinese task failures', () => {
  it('shows the failed image count when a partial failure has no task error', () => {
    render(
      <I18nextProvider i18n={createLocaleI18n('zh')}>
        <Sidebar
          selectedNoteId={null}
          onSelectNote={vi.fn()}
          onNewNote={vi.fn()}
          notes={[]}
          generatingNotes={[{
            id: 'gen-1', taskId: 'task-1', taskFolder: 'folder-1', title: '课件',
            content: '', createdAt: new Date(), status: 'partial_failure',
            failedImages: [{ page_key: 'f1', filename: 'frame.png', error: '429' }],
          }]}
        />
      </I18nextProvider>,
    )
    expect(screen.getByText('1 张图片解析失败')).toBeVisible()
  })

  it('shows the reason and next step once in Chinese on an enrichment card', () => {
    const i18n = createLocaleI18n('zh')
    const failedEnrichment: GeneratingNote = {
      id: 'gen-1',
      taskId: 'task-1',
      taskFolder: 'folder-1',
      title: 'Enrich Note',
      content: '',
      status: 'error',
      errorMessage: 'Task timed out',
      enrichment: true,
      createdAt: new Date(),
      stages: [{ name: 'recording', label: 'Recording', status: 'error', progress: 0 }],
    }
    render(
      <I18nextProvider i18n={i18n}>
        <Sidebar
          selectedNoteId={null}
          onSelectNote={vi.fn()}
          onNewNote={vi.fn()}
          notes={[]}
          generatingNotes={[failedEnrichment]}
        />
      </I18nextProvider>,
    )

    expect(
      screen.getAllByText(
        '服务超时停止。请回到原笔记，在工具栏中选择“更多操作” → “补充录音丰富笔记”重试。',
      ),
    ).toHaveLength(1)
  })
})
