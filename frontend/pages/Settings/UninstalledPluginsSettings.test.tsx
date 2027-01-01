import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UninstalledPluginsSettings } from './UninstalledPluginsSettings'

type Uninstalled = { id: string; titles: Record<string, string>; document_count: number; updated_at: string }
type Snapshot = {
  status: 'loading' | 'ready' | 'error'
  plugins: never[]
  uninstalled: Uninstalled[]
  error: unknown
  clientErrors: Record<string, string>
}
type DialogProps = { pluginId: string; title: string; onClose: () => void; onChanged: () => void }

const mocks = vi.hoisted(() => {
  let snapshot: Snapshot = { status: 'ready', plugins: [], uninstalled: [], error: null, clientErrors: {} }
  const listeners = new Set<() => void>()
  const api = {
    listPluginDocuments: vi.fn(),
    deletePluginDocument: vi.fn(),
    exportPluginDocument: vi.fn(),
    restoreTrashItem: vi.fn(),
  }
  const notifications = { notifySuccess: vi.fn(), notifyError: vi.fn() }
  const dialog: { props: DialogProps | null } = { props: null }
  return {
    api,
    notifications,
    dialog,
    captureError: vi.fn(),
    downloadTextFile: vi.fn(),
    refreshPlugins: vi.fn(),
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

const { api, notifications, dialog, refreshPlugins, setSnapshot } = mocks

vi.mock('../../platform/optionalPlugins', () => ({
  pluginStore: mocks.pluginStore,
  refreshPlugins: mocks.refreshPlugins,
}))
vi.mock('@/services/api', () => ({ apiService: mocks.api }))
vi.mock('@/lib/errors', () => ({ captureError: mocks.captureError }))
vi.mock('@/lib/imageActions', () => ({ downloadTextFile: mocks.downloadTextFile }))
vi.mock('@/components/NotificationSystem', () => ({
  useTaskNotifications: () => mocks.notifications,
}))
vi.mock('./PluginDocumentsDialog', () => ({
  PluginDocumentsDialog: (props: DialogProps) => {
    dialog.props = props
    return (
      <div role="dialog" aria-label={props.title}>
        <button type="button" onClick={props.onChanged}>
          dialog-change
        </button>
        <button type="button" onClick={props.onClose}>
          dialog-close
        </button>
      </div>
    )
  },
}))

const i18n = createLocaleI18n('zh', initReactI18next)

const row = {
  id: 'flashcards',
  titles: { zh: '单词卡片', en: 'Flashcards' },
  document_count: 2,
  updated_at: '2026-12-20T10:00:00Z',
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

function resetStore(uninstalled: Uninstalled[] = []) {
  setSnapshot({ status: 'ready', plugins: [], uninstalled, error: null, clientErrors: {} })
}

async function openDeleteAll() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '更多操作：单词卡片' }))
  await user.click(await screen.findByRole('menuitem', { name: '全部删除' }))
  return user
}

describe('UninstalledPluginsSettings', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    resetStore()
    dialog.props = null
    refreshPlugins.mockResolvedValue(undefined)
    api.listPluginDocuments.mockResolvedValue({ documents: [], total: 0 })
    api.deletePluginDocument.mockResolvedValue({ success: true })
    api.restoreTrashItem.mockResolvedValue({ success: true })
    await i18n.changeLanguage('zh')
  })

  it('shows the module only while uninstalled plugins still hold content', () => {
    const { container } = render(<UninstalledPluginsSettings />)
    expect(container).toBeEmptyDOMElement()

    act(() => {
      resetStore([row])
    })
    expect(screen.getByRole('heading', { name: '已卸载插件留下的内容' })).toBeInTheDocument()
    expect(screen.getByText('插件已经不在了，内容仍归你。')).toBeInTheDocument()
    expect(screen.getByText('单词卡片')).toBeInTheDocument()

    act(() => {
      resetStore([])
    })
    expect(screen.queryByRole('heading', { name: '已卸载插件留下的内容' })).not.toBeInTheDocument()
  })

  it('names rows by interface language with English and id fallbacks', () => {
    resetStore([
      row,
      { ...row, id: 'english-only', titles: { en: 'English Only' } },
      { ...row, id: 'legacy-docs', titles: {} },
    ])
    render(<UninstalledPluginsSettings />)
    expect(screen.getByText('单词卡片')).toBeInTheDocument()
    expect(screen.getByText('English Only')).toBeInTheDocument()
    expect(screen.getByText('legacy-docs')).toBeInTheDocument()
    const date = new Date(row.updated_at).toLocaleDateString('zh')
    expect(screen.getAllByText(`2 份内容 · 最近更新 ${date}`)).toHaveLength(3)
  })

  it('opens the documents dialog and refreshes only after the dialog closes', async () => {
    resetStore([row])
    const user = userEvent.setup()
    render(<UninstalledPluginsSettings />)
    expect(refreshPlugins).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: '查看' }))
    expect(screen.getByRole('dialog', { name: '单词卡片' })).toBeInTheDocument()
    expect(dialog.props).toMatchObject({ pluginId: 'flashcards', title: '单词卡片' })

    await user.click(screen.getByRole('button', { name: 'dialog-change' }))
    expect(refreshPlugins).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'dialog-close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(1))

    act(() => {
      dialog.props?.onChanged()
    })
    expect(refreshPlugins).toHaveBeenCalledTimes(2)
  })

  it('asks for confirmation before deleting all documents and can undo it', async () => {
    resetStore([row])
    api.listPluginDocuments.mockResolvedValue({
      documents: [documentRow('d1', 'Alpha'), documentRow('d2', 'Beta')],
      total: 2,
    })
    render(<UninstalledPluginsSettings />)
    const user = await openDeleteAll()
    const confirmation = screen.getByRole('dialog', { name: '把 2 份内容移到废纸篓' })
    expect(confirmation).toHaveTextContent('"单词卡片的内容"')
    expect(confirmation).toHaveTextContent('将移到废纸篓，7 天内可以恢复')
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.listPluginDocuments).not.toHaveBeenCalled()
    expect(api.deletePluginDocument).not.toHaveBeenCalled()

    await openDeleteAll()
    await user.click(screen.getByRole('button', { name: '删除' }))
    await waitFor(() =>
      expect(api.listPluginDocuments).toHaveBeenCalledWith({ plugin_id: 'flashcards', limit: 200, offset: 0 }),
    )
    expect(api.deletePluginDocument).toHaveBeenCalledWith('d1')
    expect(api.deletePluginDocument).toHaveBeenCalledWith('d2')
    await waitFor(() =>
      expect(notifications.notifySuccess).toHaveBeenCalledWith(
        '已移到废纸篓',
        '2 份内容已移到废纸篓',
        true,
        expect.objectContaining({ label: '撤销' }),
      ),
    )
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('dialog', { name: '把 2 份内容移到废纸篓' })).not.toBeInTheDocument()

    const undo = notifications.notifySuccess.mock.calls[0][3] as { onClick: () => void }
    await act(async () => {
      await undo.onClick()
    })
    expect(api.restoreTrashItem).toHaveBeenCalledWith('plugin_document', 'd1')
    expect(api.restoreTrashItem).toHaveBeenCalledWith('plugin_document', 'd2')
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(2))
  })

  it('states how many documents were deleted when part of the delete fails', async () => {
    resetStore([row])
    api.listPluginDocuments.mockResolvedValue({
      documents: [documentRow('d1', 'Alpha'), documentRow('d2', 'Beta')],
      total: 2,
    })
    api.deletePluginDocument.mockImplementation(async (id: string) => {
      if (id === 'd1') return { success: true }
      throw new Error('still in use')
    })
    render(<UninstalledPluginsSettings />)
    const user = await openDeleteAll()
    await user.click(screen.getByRole('button', { name: '删除' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('已删除 1 份，1 份没有删除：still in use')
    expect(notifications.notifySuccess).toHaveBeenCalledWith(
      '已移到废纸篓',
      '1 份内容已移到废纸篓',
      true,
      expect.objectContaining({ label: '撤销' }),
    )
    await waitFor(() => expect(refreshPlugins).toHaveBeenCalledTimes(1))
  })

  it('reports a delete-all attempt that removed nothing', async () => {
    resetStore([row])
    api.listPluginDocuments.mockResolvedValue({ documents: [documentRow('d1', 'Alpha')], total: 1 })
    api.deletePluginDocument.mockRejectedValue(new Error('disk full'))
    render(<UninstalledPluginsSettings />)
    const user = await openDeleteAll()
    await user.click(screen.getByRole('button', { name: '删除' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('没有删除：disk full')
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
    expect(refreshPlugins).not.toHaveBeenCalled()
  })

  it('exports all documents as one Markdown file', async () => {
    resetStore([row])
    api.listPluginDocuments.mockResolvedValue({
      documents: [documentRow('d1', 'Alpha'), documentRow('d2', 'Beta')],
      total: 2,
    })
    api.exportPluginDocument.mockImplementation(async (id: string) => ({
      file_name: `${id}.md`,
      media_type: 'text/markdown',
      content: id === 'd1' ? 'Body one' : 'Body two',
    }))
    const user = userEvent.setup()
    render(<UninstalledPluginsSettings />)
    await user.click(screen.getByRole('button', { name: '更多操作：单词卡片' }))
    await user.click(await screen.findByRole('menuitem', { name: '导出全部' }))
    await waitFor(() =>
      expect(mocks.downloadTextFile).toHaveBeenCalledWith(
        '# Alpha\n\nBody one\n\n# Beta\n\nBody two\n',
        '单词卡片.md',
        'text/markdown',
      ),
    )
  })
})
