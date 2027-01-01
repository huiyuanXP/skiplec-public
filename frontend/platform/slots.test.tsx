import { Context } from '@deepseek-ai/cordis'
import * as Renderer from '@deepseek-ai/dsh-client-ui-renderer'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { act, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderSlotTree, createSyncSlotsContext, type SlotPropsBundle } from '../test/slotHarness'
import { SLOT_DECLARATIONS } from './slots'
import { coreCatalogPlugin, coreFeaturePlugins, rootHooksPlugin } from './corePlugins'
import { installAbsentSessionScope, provideModuleService } from './modules'
import { registerPaperPanel, registerWorkbenchPanel, type PanelContribution, type PanelSlot } from './workbenchPanels'
import { vibeStudyPlugin } from '../components/VibeStudy/plugin'
import type { VibeRuntime } from '../components/VibeStudy/vibeRuntime'
import { createVibeTestServer, type VibeTestServer } from '../components/VibeStudy/vibeTestServer'
import { setAuthToken } from '../services/api/client'
import { apiService } from '../services/api'
import { refreshPlugins } from './optionalPlugins'
import { announceSignOut, setAccountSession } from '../lib/accountSession'
import { publishNotesDeleted } from '../lib/noteDeletions'
import { defaultLayout, normalizeLayout } from '../components/Workbench/workbenchLayout'
import { TEST_PANEL_METAS } from '../test/workbenchFixture'
import type { SettingsSectionMeta } from './settingsCatalog'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('../components/ChatInterface', () => ({
  ChatInterface: () => <div data-testid="core-chat-panel">Chat panel</div>,
}))

vi.mock('../components/Sidebar', () => ({
  Sidebar: () => <div data-testid="core-notes-panel">Notes panel</div>,
}))


/** A client with the core plugins loaded, ready for an optional one. */
async function coreContext() {
  const ctx = new Context()
  provideModuleService(ctx)
  const renderer = ctx.plugin({ name: 'ui-renderer', inject: [...Renderer.inject], apply: Renderer.apply })
  await renderer.await()
  installAbsentSessionScope(ctx)
  await ctx.plugin(coreCatalogPlugin).await()
  await ctx.plugin(rootHooksPlugin).await()
  ctx.slots.register({ name: 'root', children: SLOT_DECLARATIONS } as never, (() => null) as never)
  for (const plugin of coreFeaturePlugins) await ctx.plugin(plugin).await()
  return ctx
}

const noopComponent = () => <div data-testid="noop" />

function panelContribution<K extends PanelSlot = 'workbench.panel'>(
  id: string,
  order: number,
  component: PanelContribution<K>['component'],
): PanelContribution<K> {
  return {
    id,
    labelKey: id,
    icon: () => null,
    defaultSlot: 'left',
    order,
    component,
  }
}

let server: VibeTestServer

beforeEach(() => {
  server = createVibeTestServer()
  vi.stubGlobal('fetch', server.fetch)
})

afterEach(() => {
  server.reset()
  vi.unstubAllGlobals()
  setAccountSession(null)
  setAuthToken(null)
})

const runningTurns = () => [...server.turns.values()].filter((turn) => turn.status === 'running')

function promptExplain(runtime: VibeRuntime, taskId: string) {
  return runtime.agents.prompt(`explain:${taskId}`, {
    id: 'explain',
    lock: 'explain',
    kind: 'explain',
    context: { model: 'm', scope: { task_id: taskId } } as never,
    input: {},
  })
}

describe('Cordis slot registry integration', () => {
  it('registers the core and optional panels through typed slots', () => {
    const ctx = createSyncSlotsContext(() => null)
    const panelIds = ctx.slots.entriesOfSlot('workbench.panel').map((entry) => entry.options.id)
    expect(panelIds).toEqual(expect.arrayContaining(['notes', 'pdf', 'video', 'map', 'chat', 'vibe']))
    const metaIds = ctx.slots
      .entriesOfSlot('workbench.panel')
      .map((entry) => (entry.options.meta as PanelContribution).id)
    expect(metaIds).toEqual(expect.arrayContaining(['notes', 'pdf', 'video', 'map', 'chat', 'vibe']))
    expect(metaIds).toHaveLength(panelIds.length)
  })

  it('orders paper entries by contribution order and keeps their ids separate from the note catalog', () => {
    const ctx = createSyncSlotsContext(() => null)
    const entries = ctx.slots.entriesOfSlot('paper.panel')
    const ids = entries.map((entry) => entry.options.id)
    expect(ids).toEqual(['files', 'pdf', 'figures', 'notes', 'chat'])
    const panels = entries.map((entry) => entry.options.meta as PanelContribution<'paper.panel'>)
    expect(panels.map((panel) => panel.id)).toEqual(ids)
    expect(panels.map((panel) => panel.order)).toEqual([0, 1, 2, 3, 4])
    const { slots } = defaultLayout(panels)
    expect(slots.left.panels).toEqual(['files', 'pdf', 'figures', 'notes'])
    expect(slots.right.panels).toEqual(['chat'])
    for (const entry of entries) {
      expect(entry.options.meta).toMatchObject({ labelKey: entry.options.label, order: entry.options.order, component: entry.component })
    }
    const workbenchIds = ctx.slots.entriesOfSlot('workbench.panel').map((entry) => entry.options.id)
    expect(workbenchIds).toContain('notes')
    expect(workbenchIds).not.toContain('files')
    expect(workbenchIds).not.toContain('figures')
    const duplicate = panelContribution<'paper.panel'>('notes', 10, noopComponent)
    expect(() => registerPaperPanel(ctx, duplicate)).toThrow(/already has an entry with id "notes"/)
  })

  it('updates usePaperPanels when a plugin registers and disposes a paper panel', async () => {
    let ctx!: Context
    function Probe(props: SlotPropsBundle) {
      const usePanels = props.usePaperPanels as GlobalStandardProps['usePaperPanels']
      const panels = usePanels((snapshot) => snapshot.panels)
      return <output>{panels.map((panel) => panel.id).join(',')}</output>
    }
    const view = renderSlotTree((props) => <Probe {...props} />, {
      optional: false,
      setup(context) {
        ctx = context
      },
    })
    const coreIds = 'files,pdf,figures,notes,chat'
    expect(view.container.textContent).toBe(coreIds)
    let fiber!: ReturnType<Context['plugin']>
    await act(async () => {
      fiber = ctx.plugin({
        name: 'test-paper-panel',
        inject: ['slots'],
        apply(pluginCtx: Context) {
          registerPaperPanel(pluginCtx, panelContribution<'paper.panel'>('extra', -1, noopComponent))
        },
      })
      await fiber.await()
    })
    expect(view.container.textContent).toBe(`extra,${coreIds}`)
    await act(async () => {
      await fiber.dispose()
    })
    expect(view.container.textContent).toBe(coreIds)
  })

  it('projects panel and settings metadata from slots and keeps one generic catalog for other lists', () => {
    const ctx = createSyncSlotsContext(() => null)
    expect(ctx.get('panelCatalog' as never)).toBeUndefined()
    expect(ctx.get('settingsCatalog' as never)).toBeUndefined()
    expect(ctx.purposeCatalog.get('chat')).toBeDefined()
    expect(ctx.commandCatalog.get('html-notes')).toBeDefined()
    expect(ctx.routeCatalog.get('html-notes')).toBeDefined()
  })

  it('reads settings section metadata from the registered slot entries', () => {
    const ctx = createSyncSlotsContext(() => null)
    const sections = ctx.slots.entriesOfSlot('settings.section')
    expect(sections.map((entry) => (entry.options.meta as SettingsSectionMeta).id)).toEqual([
      'account',
      'models',
      'reading',
      'ai',
      'agents',
      'plugins',
      'shares',
    ])
    expect(sections.every((entry) => entry.options.label === (entry.options.meta as SettingsSectionMeta).labelKey)).toBe(true)
  })

  it('shows the uninstalled plugin content item only while that content remains', async () => {
    const listPlugins = vi.spyOn(apiService, 'listPlugins').mockResolvedValue({
      plugins: [],
      uninstalled: [
        { id: 'flashcards', titles: { zh: '单词卡片' }, document_count: 2, updated_at: '2026-12-20T10:00:00Z' },
      ],
    })
    try {
      await act(async () => {
        await refreshPlugins()
      })
      const ctx = createSyncSlotsContext(() => null)
      const itemIds = () => ctx.slots.entriesOfSlot('settings.item').map((entry) => entry.options.id)
      await waitFor(() => expect(itemIds()).toContain('plugin-content'))

      listPlugins.mockResolvedValue({ plugins: [], uninstalled: [] })
      await act(async () => {
        await refreshPlugins()
      })
      await waitFor(() => expect(itemIds()).not.toContain('plugin-content'))
    } finally {
      listPlugins.mockRestore()
    }
  })

  it('rejects a duplicate panel or slot contribution id', () => {
    const ctx = createSyncSlotsContext(() => null)
    const duplicatePanel = panelContribution('notes', 10, noopComponent)
    expect(() => registerWorkbenchPanel(ctx, duplicatePanel)).toThrow(/already has an entry/)
    expect(() =>
      ctx.slots.register({ name: 'workbench.panel', id: 'notes', order: 10 } as never, noopComponent as never),
    ).toThrow(/already has an entry with id "notes"/)
  })

  it('falls back to the default layout for a layout with only unknown panel ids', () => {
    const stored = {
      version: 1,
      slots: {
        left: { panels: ['ghost'], view: { kind: 'one', panel: 'ghost' }, collapsed: false, size: null },
        right: { panels: ['phantom'], view: { kind: 'one', panel: 'phantom' }, collapsed: false, size: null },
        top: { panels: [], view: { kind: 'none' }, collapsed: true, size: null },
      },
    }
    const layout = normalizeLayout(stored, TEST_PANEL_METAS)
    expect(layout.slots).toEqual(defaultLayout(TEST_PANEL_METAS).slots)
    expect(layout.deferred?.left.panels).toContain('ghost')
  })

  it.each(['workbench.panel', 'paper.panel'])('isolates a crashing %s entry behind its own error boundary', (name) => {
    function Boom(): JSX.Element {
      throw new Error('panel exploded')
    }
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const view = renderSlotTree(
      (slotProps) => (
        <div>
          <div data-testid="healthy-slot">
            {slotProps.renderSlot(name, {}, { only: 'test-ok' })}
          </div>
          <div data-testid="broken-slot">
            {slotProps.renderSlot(name, {}, { only: 'test-boom' })}
          </div>
        </div>
      ),
      {
        optional: false,
        setup(ctx) {
          ctx.slots.register(
            { name, id: 'test-ok', order: 90 } as never,
            (() => <div>ok panel</div>) as never,
          )
          ctx.slots.register(
            { name, id: 'test-boom', order: 91 } as never,
            Boom as never,
          )
        },
      },
    )
    expect(view.container.textContent).toContain('ok panel')
    expect(view.container.querySelector(`[data-slot-error="${name}"]`)).not.toBeNull()
    consoleError.mockRestore()
  })

  it('ends Vibe Study runs when the account changes or the plugin is disposed', async () => {
    setAccountSession('ada')
    setAuthToken('token-ada')
    const ctx = await coreContext()
    const fiber = ctx.plugin(vibeStudyPlugin)
    await fiber.await()
    const entry = ctx.slots.entriesOfSlot('workbench.panel').find((item) => item.options.id === 'vibe')
    if (!entry) throw new Error('The Vibe Study panel is not registered.')
    const { vibeRuntime, hooks } = (
      entry.inject as () => { vibeRuntime: VibeRuntime; hooks: { vibe: { getSnapshot: () => { epoch: number } } } }
    )()

    promptExplain(vibeRuntime, 'task-1')
    await waitFor(() => expect(runningTurns()).toHaveLength(1))
    setAccountSession(null)
    expect(vibeRuntime.agents.open('explain:task-1').getSnapshot()).toEqual([])
    // A new epoch makes a mounted panel start over.
    expect(hooks.vibe.getSnapshot().epoch).toBe(1)
    expect(runningTurns()).toHaveLength(1)
    expect(server.calls('DELETE', /\/vibe-study\/turns/)).toHaveLength(0)

    setAccountSession('grace')
    promptExplain(vibeRuntime, 'task-2')
    await waitFor(() => expect(runningTurns()).toHaveLength(2))
    await fiber.dispose()
    await waitFor(() => expect(server.calls('DELETE', /\/vibe-study\/turns$/)).toHaveLength(1))
    expect(runningTurns()).toEqual([])
    expect(promptExplain(vibeRuntime, 'task-3')).toBeNull()
  })

  it('stops server turns with the departing token on sign-out', async () => {
    setAccountSession('ada')
    setAuthToken('token-ada')
    const ctx = await coreContext()
    const fiber = ctx.plugin(vibeStudyPlugin)
    await fiber.await()

    announceSignOut()
    setAuthToken(null)
    await waitFor(() => expect(server.calls('DELETE', /\/vibe-study\/turns$/)).toHaveLength(1))
    expect(server.calls('DELETE', /\/vibe-study\/turns$/)[0].authorization).toBe('Bearer token-ada')
    await fiber.dispose()
  })

  it('stops server turns when a disabled plugin starts after the account is known', async () => {
    setAccountSession('ada')
    setAuthToken('token-ada')

    vibeStudyPlugin.disabled()

    await waitFor(() => expect(server.calls('DELETE', /\/vibe-study\/turns$/)).toHaveLength(1))
    expect(server.calls('DELETE', /\/vibe-study\/turns$/)[0].authorization).toBe('Bearer token-ada')
  })

  it('stops server turns when a disabled plugin learns the account later', async () => {
    setAccountSession(null)
    setAuthToken('token-later')

    vibeStudyPlugin.disabled()
    expect(server.calls('DELETE', /\/vibe-study\/turns$/)).toHaveLength(0)
    setAccountSession('ada')

    await waitFor(() => expect(server.calls('DELETE', /\/vibe-study\/turns$/)).toHaveLength(1))
    expect(server.calls('DELETE', /\/vibe-study\/turns$/)[0].authorization).toBe('Bearer token-later')
  })

  it('ends the Vibe Study runs of deleted notes while the plugin is loaded', async () => {
    const ctx = await coreContext()
    const fiber = ctx.plugin(vibeStudyPlugin)
    await fiber.await()
    const entry = ctx.slots.entriesOfSlot('workbench.panel').find((item) => item.options.id === 'vibe')
    if (!entry) throw new Error('The Vibe Study panel is not registered.')
    const { vibeRuntime } = (entry.inject as () => { vibeRuntime: VibeRuntime })()
    for (const [index, taskId] of ['task-1', 'task-2', 'task-3'].entries()) {
      promptExplain(vibeRuntime, taskId)
      await waitFor(() => expect(runningTurns()).toHaveLength(index + 1))
    }

    publishNotesDeleted(['task-1', 'task-2'])
    expect(vibeRuntime.agents.open('explain:task-1').getSnapshot()).toEqual([])
    expect(vibeRuntime.agents.open('explain:task-2').getSnapshot()).toEqual([])
    expect(vibeRuntime.agents.open('explain:task-3').getSnapshot()).toHaveLength(1)
    expect(server.calls('DELETE', /\/vibe-study\/turns/)).toHaveLength(0)

    const forgetNote = vi.spyOn(vibeRuntime, 'forgetNote')
    await fiber.dispose()
    await waitFor(() => expect(server.calls('DELETE', /\/vibe-study\/turns$/)).toHaveLength(1))
    publishNotesDeleted(['task-3'])
    expect(forgetNote).not.toHaveBeenCalled()
  })

  it('removes every slot contribution when the Vibe Study plugin is disposed', async () => {
    const ctx = await coreContext()

    expect(ctx.slots.entriesOfSlot('workbench.panel').some((entry) => entry.options.id === 'vibe')).toBe(false)
    const fiber = ctx.plugin(vibeStudyPlugin)
    await fiber.await()
    const slots = ctx.slots
    expect(slots.entriesOfSlot('workbench.panel').some((entry) => entry.options.id === 'vibe')).toBe(true)
    expect(slots.entriesOfSlot('note.decoration').some((entry) => entry.options.id === 'study-anchors')).toBe(true)
    expect(slots.entriesOfSlot('term.action').map(({ options }) => [options.id, options.order])).toEqual([
      ['explain', 0],
      ['deep-learn', 10],
      ['self-test', 11],
    ])
    expect(ctx.purposeCatalog.get('vibe_study')).toBeDefined()

    await fiber.dispose()
    expect(slots.entriesOfSlot('workbench.panel').some((entry) => entry.options.id === 'vibe')).toBe(false)
    expect(slots.entriesOfSlot('note.decoration').some((entry) => entry.options.id === 'study-anchors')).toBe(false)
    expect(slots.entriesOfSlot('term.action').some((entry) => entry.options.id === 'deep-learn')).toBe(false)
    expect(slots.entriesOfSlot('term.action').some((entry) => entry.options.id === 'self-test')).toBe(false)
    expect(ctx.purposeCatalog.get('vibe_study')).toBeUndefined()
  })

  it('shows Chat on the right when Vibe Study is disabled while core panels stay registered', async () => {
    function Probe(props: SlotPropsBundle) {
      const usePanels = props.useWorkbenchPanels as <S>(selector: (snapshot: { panels: PanelContribution[] }) => S) => S
      const snapshot = usePanels((value) => value)
      const layout = defaultLayout(snapshot.panels)
      return (
        <div>
          <output data-testid="right-panel">{layout.slots.right.view.kind === 'one' ? layout.slots.right.view.panel : ''}</output>
          <output data-testid="panel-ids">{snapshot.panels.map((panel) => panel.id).join(',')}</output>
          {props.renderSlot('workbench.panel', { chat: {} } as never, { only: 'chat' })}
        </div>
      )
    }
    const view = renderSlotTree(
      (slotProps) => <Probe {...slotProps} />,
      { disabledPlugins: ['vibe-study'] },
    )
    expect(view.container.querySelector('[data-testid="right-panel"]')?.textContent).toBe('chat')
    const ids = view.container.querySelector('[data-testid="panel-ids"]')?.textContent ?? ''
    expect(ids).not.toContain('vibe')
    expect(ids).toEqual(expect.stringContaining('chat'))
    expect(ids).toEqual(expect.stringContaining('notes'))
    await waitFor(() => expect(view.container.querySelector('[data-testid="core-chat-panel"]')).not.toBeNull())
  })
})
