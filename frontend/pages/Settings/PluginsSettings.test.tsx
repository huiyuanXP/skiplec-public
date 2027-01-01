import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TFunction } from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import operations from '../../../sdk/operations.json'
import type { PluginView } from '@/services/api/pluginsApi'
import { describePermissions, PERMISSION_SCOPES } from './pluginPermissions'
import { PluginsSettings } from './PluginsSettings'

type Uninstalled = { id: string; titles: Record<string, string>; document_count: number; updated_at: string }
type Snapshot = {
  status: 'loading' | 'ready' | 'error'
  plugins: PluginView[]
  uninstalled: Uninstalled[]
  error: unknown
  clientErrors: Record<string, string>
}

const mocks = vi.hoisted(() => {
  let snapshot: Snapshot = { status: 'ready', plugins: [], uninstalled: [], error: null, clientErrors: {} }
  const listeners = new Set<() => void>()
  const api = {
    listPlugins: vi.fn(),
    setPluginEnabled: vi.fn(),
    retryPluginEvents: vi.fn(),
    listPluginDocuments: vi.fn(),
    getPluginDocument: vi.fn(),
    exportPluginDocument: vi.fn(),
    deletePluginDocument: vi.fn(),
    listHtmlNotes: vi.fn(),
    restoreTrashItem: vi.fn(),
  }
  const notifications = { notifySuccess: vi.fn(), notifyError: vi.fn() }
  return {
    api,
    notifications,
    captureError: vi.fn(),
    downloadTextFile: vi.fn(),
    refreshPlugins: vi.fn(),
    setPluginEnabled: vi.fn(),
    pluginStore: {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    setSnapshot(next: Partial<Snapshot>) {
      snapshot = { ...snapshot, ...next }
      for (const listener of [...listeners]) listener()
    },
  }
})

const { api, notifications, refreshPlugins, setPluginEnabled, setSnapshot } = mocks

vi.mock('../../platform/optionalPlugins', () => ({
  pluginStore: mocks.pluginStore,
  refreshPlugins: mocks.refreshPlugins,
  setPluginEnabled: mocks.setPluginEnabled,
}))
vi.mock('@/services/api', () => ({ apiService: mocks.api }))
vi.mock('@/lib/errors', () => ({ captureError: mocks.captureError }))
vi.mock('@/lib/imageActions', () => ({ downloadTextFile: mocks.downloadTextFile }))
vi.mock('@/components/NotificationSystem', () => ({
  useTaskNotifications: () => mocks.notifications,
}))
vi.mock('@/components/TrashDialog', () => ({ TrashDialog: () => null }))
vi.mock('@/components/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }))
vi.mock('@/components/ui/SectionNotice', () => ({
  SectionNotice: ({ kind }: { kind: string }) => <div data-testid={`section-notice-${kind}`} />,
}))

const i18n = createLocaleI18n('zh', initReactI18next)

function resetStore(patch: Partial<Snapshot> = {}) {
  setSnapshot({ status: 'ready', plugins: [], uninstalled: [], error: null, clientErrors: {}, ...patch })
}

function plugin(overrides: Partial<PluginView> = {}): PluginView {
  return {
    id: 'flashcards',
    version: '1.2.0',
    text: { zh: { title: '单词卡片', description: '把笔记做成卡片' }, en: { title: 'Flashcards' } },
    status: 'ready',
    error: null,
    enabled: true,
    default_enabled: true,
    permissions: [],
    operations: [],
    purposes: [],
    document_count: 0,
    failed_events: 0,
    last_event_error: null,
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function listItemFor(name: string): HTMLElement {
  const item = screen.getByText(name).closest('li')
  if (!item) throw new Error(`Missing row for ${name}`)
  return item
}

function lastUndoAction(): { onClick: () => void } {
  const call = notifications.notifySuccess.mock.calls.at(-1)
  if (!call) throw new Error('Missing notification')
  return call[3] as { onClick: () => void }
}

function documentRow(id: string, title: string) {
  return {
    id,
    plugin_id: 'flashcards',
    collection: 'cards',
    key: id,
    title,
    links: [],
    version: 1,
    size: 10,
    created_at: '2026-12-20T10:00:00Z',
    updated_at: '2026-12-20T10:00:00Z',
  }
}

describe('PluginsSettings', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    resetStore()
    refreshPlugins.mockResolvedValue(undefined)
    setPluginEnabled.mockImplementation(async (id: string, enabled: boolean) => plugin({ id, enabled }))
    api.retryPluginEvents.mockResolvedValue({ retried: 1 })
    api.listHtmlNotes.mockResolvedValue([])
    api.listPluginDocuments.mockResolvedValue({ documents: [], total: 0 })
    api.deletePluginDocument.mockResolvedValue({ success: true })
    api.restoreTrashItem.mockResolvedValue({ success: true })
    await i18n.changeLanguage('zh')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('refreshes once when the tab opens and lists an empty catalog', async () => {
    const { rerender } = render(<PluginsSettings active={false} />)
    expect(refreshPlugins).not.toHaveBeenCalled()
    rerender(<PluginsSettings active={true} />)
    expect(refreshPlugins).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('heading', { name: '插件' })).toBeInTheDocument()
    expect(
      screen.getByText('开关只影响你的账户。停用会停止它正在进行的任务，已有内容保留。'),
    ).toBeInTheDocument()
    expect(screen.getByText('没有安装插件。')).toBeInTheDocument()

    rerender(<PluginsSettings active={false} />)
    rerender(<PluginsSettings active={true} />)
    expect(refreshPlugins).toHaveBeenCalledTimes(2)
  })

  it('shows the loading state and explains a failed first load with a retry', async () => {
    resetStore({ status: 'loading' })
    render(<PluginsSettings />)
    expect(screen.getByRole('heading', { name: '插件' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('加载中…')
    expect(screen.queryByText(/开关只影响你的账户/)).not.toBeInTheDocument()
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(1))

    resetStore({ status: 'error', error: new Error('Failed to fetch') })
    expect(await screen.findByRole('alert')).toHaveTextContent('插件列表没有加载出来。')
    expect(screen.getByRole('alert')).toHaveTextContent('网络请求失败')
    await userEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(refreshPlugins).toHaveBeenCalledTimes(2)
  })

  it('keeps the existing list and explains a failed refresh above it', async () => {
    resetStore({ status: 'error', plugins: [plugin()], error: new Error('storage: response lost') })
    render(<PluginsSettings />)
    expect(screen.getByText('单词卡片')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('插件列表没有加载出来。')
    expect(screen.getByRole('alert')).toHaveTextContent('storage: response lost')
  })

  it('disables immediately without prompting and lets the user undo', async () => {
    resetStore({ plugins: [plugin()] })
    const user = userEvent.setup()
    render(<PluginsSettings />)
    const toggle = screen.getByRole('switch', { name: '启用 单词卡片' })
    expect(toggle).toBeChecked()
    await user.click(toggle)

    await waitFor(() => expect(setPluginEnabled).toHaveBeenCalledWith('flashcards', false))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(notifications.notifySuccess).toHaveBeenLastCalledWith(
      '已停用 单词卡片',
      '',
      true,
      expect.objectContaining({ label: '撤销' }),
    )
    const action = lastUndoAction()
    await act(async () => {
      action.onClick()
    })
    expect(setPluginEnabled).toHaveBeenLastCalledWith('flashcards', true)
  })

  it('enables a disabled plugin and confirms it once', async () => {
    resetStore({ plugins: [plugin({ enabled: false })] })
    const user = userEvent.setup()
    render(<PluginsSettings />)
    const toggle = screen.getByRole('switch', { name: '启用 单词卡片' })
    expect(toggle).not.toBeChecked()
    await user.click(toggle)
    await waitFor(() => expect(setPluginEnabled).toHaveBeenCalledWith('flashcards', true))
    expect(notifications.notifySuccess).toHaveBeenLastCalledWith('已启用 单词卡片', '')
  })

  it('keeps the switch in place when saving fails and retries after a failure', async () => {
    resetStore({ plugins: [plugin()] })
    const pending = deferred<PluginView>()
    setPluginEnabled.mockReturnValueOnce(pending.promise)
    const user = userEvent.setup()
    render(<PluginsSettings />)
    const toggle = screen.getByRole('switch', { name: '启用 单词卡片' })
    await user.click(toggle)
    expect(toggle).toBeDisabled()
    await act(async () => {
      pending.reject(new Error('storage: response lost'))
      await Promise.resolve()
    })
    await waitFor(() => expect(toggle).toBeChecked())
    expect(toggle).toBeEnabled()
    expect(screen.getByText(/没有保存，请重试。/)).toHaveTextContent('storage: response lost')
    expect(mocks.captureError).toHaveBeenCalledWith(expect.any(Error), 'plugin-toggle')

    await user.click(toggle)
    await waitFor(() => expect(setPluginEnabled).toHaveBeenCalledTimes(2))
    expect(notifications.notifySuccess).toHaveBeenLastCalledWith(
      '已停用 单词卡片',
      '',
      true,
      expect.objectContaining({ label: '撤销' }),
    )
    await waitFor(() => expect(screen.queryByText(/没有保存，请重试。/)).not.toBeInTheDocument())
  })

  it('sorts problem rows first in server order and the rest by name', () => {
    const rows = [
      plugin({ id: 'zeta', text: { zh: { title: 'Zeta' }, en: { title: 'Zeta' } } }),
      plugin({ id: 'flashcards', status: 'failed', error: 'broken', text: { zh: { title: 'Flashcards' } } }),
      plugin({ id: 'alpha', text: { zh: { title: 'Alpha' }, en: { title: 'Alpha' } } }),
      plugin({ id: 'recorder', status: 'offline', error: 'offline', text: { zh: { title: 'Recorder' } } }),
      plugin({ id: 'middle', text: { zh: { title: 'Middle' }, en: { title: 'Middle' } } }),
      plugin({ id: 'glossary', failed_events: 2, text: { zh: { title: 'Glossary' }, en: { title: 'Glossary' } } }),
    ]
    resetStore({ plugins: rows })
    render(<PluginsSettings />)
    const ids = screen.getAllByRole('listitem').map((item) => item.getAttribute('data-plugin-item'))
    expect(ids).toEqual(['flashcards', 'recorder', 'glossary', 'alpha', 'middle', 'zeta'])
    expect(screen.getByTestId('section-notice-failed')).toBeInTheDocument()
  })

  it('shows failed rows without a switch and copies the error message', async () => {
    resetStore({
      plugins: [
        plugin({
          status: 'failed',
          enabled: false,
          version: '0.9.1',
          error: "Cannot find module './index.js'",
        }),
      ],
    })
    const user = userEvent.setup()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    render(<PluginsSettings />)
    expect(screen.getByText('加载失败')).toBeInTheDocument()
    expect(screen.getByText("Cannot find module './index.js'")).toBeInTheDocument()
    expect(screen.getByText('修好插件文件后重启 Skiplec，会重新加载。')).toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '详情：单词卡片' })).not.toBeInTheDocument()
    expect(screen.getByTestId('section-notice-failed')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '复制错误信息' }))
    expect(writeText).toHaveBeenCalledWith("单词卡片 0.9.1\nCannot find module './index.js'")
    expect(await screen.findByRole('button', { name: '已复制' })).toBeInTheDocument()
  })

  it('says so when the browser refuses to copy the error message', async () => {
    resetStore({ plugins: [plugin({ status: 'failed', enabled: false, error: 'boom' })] })
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    render(<PluginsSettings />)
    await user.click(screen.getByRole('button', { name: '复制错误信息' }))
    expect(await screen.findByText('复制失败。请选中文字手动复制。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '已复制' })).not.toBeInTheDocument()
  })

  it('keeps the offline tag and switch until the plugin recovers', async () => {
    resetStore({ plugins: [plugin({ status: 'offline', error: 'connect ECONNREFUSED' })] })
    render(<PluginsSettings />)
    expect(screen.getByText('暂时离线')).toBeInTheDocument()
    expect(screen.getByText('connect ECONNREFUSED')).toBeInTheDocument()
    expect(screen.getByText('Skiplec 正在自动重试。')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '启用 单词卡片' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '复制错误信息' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('section-notice-failed')).not.toBeInTheDocument()

    act(() => {
      setSnapshot({ plugins: [plugin()] })
    })
    expect(screen.queryByText('暂时离线')).not.toBeInTheDocument()
    expect(screen.queryByText('Skiplec 正在自动重试。')).not.toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '启用 单词卡片' })).toBeChecked()
  })

  it('polls while an offline plugin stays visible and stops after recovery', async () => {
    vi.useFakeTimers()
    resetStore({ plugins: [plugin({ status: 'offline', error: 'offline' })] })
    render(<PluginsSettings />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(refreshPlugins).toHaveBeenCalledTimes(1)
    refreshPlugins.mockClear()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(refreshPlugins).toHaveBeenCalledTimes(1)

    act(() => {
      setSnapshot({ plugins: [plugin()] })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(refreshPlugins).toHaveBeenCalledTimes(1)
  })

  it('marks a client load failure, keeps the switch usable and copies the message', async () => {
    resetStore({ plugins: [plugin()], clientErrors: { flashcards: 'vendor chunk failed' } })
    const user = userEvent.setup()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    render(<PluginsSettings />)
    expect(screen.getByText('加载失败')).toBeInTheDocument()
    expect(screen.getByText('vendor chunk failed')).toBeInTheDocument()
    expect(screen.getByText('刷新页面会重新加载。')).toBeInTheDocument()
    expect(screen.getByTestId('section-notice-failed')).toBeInTheDocument()
    const toggle = screen.getByRole('switch', { name: '启用 单词卡片' })
    expect(toggle).toBeEnabled()
    expect(screen.getByRole('button', { name: '详情：单词卡片' })).toBeInTheDocument()

    await user.click(toggle)
    await waitFor(() => expect(setPluginEnabled).toHaveBeenCalledWith('flashcards', false))
    await user.click(screen.getByRole('button', { name: '复制错误信息' }))
    expect(writeText).toHaveBeenCalledWith('单词卡片 1.2.0\nvendor chunk failed')
  })

  it('resends undelivered changes and refreshes the list', async () => {
    resetStore({
      plugins: [plugin({ failed_events: 2, last_event_error: 'connection refused' })],
    })
    const pending = deferred<{ retried: number }>()
    api.retryPluginEvents.mockReturnValueOnce(pending.promise)
    const user = userEvent.setup()
    render(<PluginsSettings />)
    expect(screen.getByText('有 2 次变动没有通知到它：connection refused')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重新发送' }))
    expect(api.retryPluginEvents).toHaveBeenCalledWith('flashcards')
    expect(screen.getByRole('status')).toHaveTextContent('正在发送…')
    expect(screen.queryByRole('button', { name: '重新发送' })).not.toBeInTheDocument()
    await act(async () => {
      pending.resolve({ retried: 2 })
      await pending.promise
    })
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('button', { name: '重新发送' })).toBeInTheDocument()
  })

  it('explains a failed resend and sends again on retry', async () => {
    resetStore({ plugins: [plugin({ failed_events: 1, last_event_error: 'connection refused' })] })
    api.retryPluginEvents.mockRejectedValueOnce(new Error('gateway down'))
    const user = userEvent.setup()
    render(<PluginsSettings />)
    await user.click(screen.getByRole('button', { name: '重新发送' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('没有发送，请重试。')
    expect(alert).toHaveTextContent('gateway down')
    expect(mocks.captureError).toHaveBeenCalledWith(expect.any(Error), 'plugin-resend-events')

    await user.click(screen.getByRole('button', { name: '重新发送' }))
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(2))
    expect(screen.queryByText(/没有发送，请重试。/)).not.toBeInTheDocument()
  })

  it('expands details with permissions, tools and the permission-free wording', async () => {
    resetStore({
      plugins: [
        plugin({
          id: 'flashcards',
          version: '2.3.4',
          permissions: ['models:invoke', 'notes:read', 'sources:read', 'future:read'],
          operations: ['note.get', 'note.save'],
          text: { zh: { title: '单词卡片' } },
        }),
        plugin({
          id: 'glossary',
          permissions: [],
          operations: [],
          text: { zh: { title: '术语表' } },
        }),
      ],
    })
    const user = userEvent.setup()
    render(<PluginsSettings />)
    expect(screen.queryByText('版本')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '详情：术语表' }))
    const glossary = listItemFor('术语表')
    expect(within(glossary).getByText('只使用界面，不单独申请权限')).toBeInTheDocument()
    expect(within(glossary).queryByText('提供给 Agent 的工具')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '详情：单词卡片' }))
    const flashcards = listItemFor('单词卡片')
    expect(within(flashcards).getByText('版本')).toBeInTheDocument()
    expect(within(flashcards).getByText('2.3.4')).toBeInTheDocument()
    expect(within(flashcards).getByText('可以使用')).toBeInTheDocument()
    expect(within(flashcards).getAllByText('读取笔记和来源')).toHaveLength(1)
    expect(within(flashcards).getByText('调用模型，用量计入你的账户')).toBeInTheDocument()
    expect(within(flashcards).getByText('future:read')).toBeInTheDocument()
    expect(within(flashcards).getByText('提供给 Agent 的工具')).toBeInTheDocument()
    expect(within(flashcards).getByText('note.get')).toBeInTheDocument()
    expect(within(flashcards).getByText('note.save')).toBeInTheDocument()
  })

  it('describes every operation scope and keeps unknown scopes as written', () => {
    const scopes = [...new Set(operations.operations.map((operation) => operation.scope))]
    expect([...PERMISSION_SCOPES].sort()).toEqual([...scopes].sort())
    const t = ((key: string) => i18n.t(key)) as TFunction
    const labels = describePermissions([...scopes, 'future:read'], t)
    for (const scope of scopes) expect(labels).not.toContain(scope)
    expect(labels).toContain('调用模型，用量计入你的账户')
    expect(labels.at(-1)).toBe('future:read')
  })

  it('opens plugin documents and refreshes after the dialog closes and after a later undo', async () => {
    resetStore({ plugins: [plugin({ document_count: 1 })] })
    api.listPluginDocuments.mockResolvedValue({ documents: [documentRow('doc1', 'Alpha')], total: 1 })
    const user = userEvent.setup()
    render(<PluginsSettings />)
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: '1 份内容' }))
    expect(screen.getByRole('dialog', { name: '单词卡片的内容' })).toBeInTheDocument()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '更多操作：Alpha' }))
    await user.click(await screen.findByRole('menuitem', { name: '删除' }))
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalled())
    expect(refreshPlugins).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog', { name: '单词卡片的内容' })).not.toBeInTheDocument()
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(2))

    const action = notifications.notifySuccess.mock.calls.find(
      (call) => (call[3] as { label?: string } | undefined)?.label === '撤销',
    )?.[3] as { onClick: () => void }
    await act(async () => {
      await action.onClick()
    })
    expect(api.restoreTrashItem).toHaveBeenCalledWith('plugin_document', 'doc1')
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(3))
  })
})
