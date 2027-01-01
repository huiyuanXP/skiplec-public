import { cloneElement, isValidElement, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import { act } from '@testing-library/react'
import { afterEach, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as Renderer from '@deepseek-ai/dsh-client-ui-renderer'
import { SLOT_DECLARATIONS, type SlotRender } from '../platform/slots'
import { coreCatalogPlugin, coreFeaturePlugins, rootHooksPlugin } from '../platform/corePlugins'
import { installAbsentSessionScope, provideModuleService } from '../platform/modules'
import { pluginIdFromPath } from '../platform/optionalPlugins'

interface OptionalModule {
  apply?: (ctx: Context) => void
}

const optionalModules = import.meta.glob('../../plugins/*/client.tsx', { eager: true }) as Record<string, OptionalModule>
const optionalManifests = import.meta.glob<{ skiplec?: { defaultEnabled?: boolean } }>(
  '../../plugins/*/package.json',
  { eager: true, import: 'default' },
)
const optionalDefaults: Record<string, boolean> = {}
for (const [path, manifest] of Object.entries(optionalManifests)) {
  optionalDefaults[pluginIdFromPath(path)] = manifest?.skiplec?.defaultEnabled ?? true
}

export interface SlotPropsBundle {
  renderSlot: SlotRender
  useWorkbenchPanels: unknown
  usePaperPanels: unknown
  usePurposes: unknown
  useCommands: unknown
  useRoutes: unknown
  useSettingsSections: unknown
}

export interface SlotHarnessOptions {
  disabledPlugins?: readonly string[]
  optional?: boolean
  setup?: (ctx: Context) => void
}

interface Mounted {
  unmount: () => void
  container: HTMLElement
}

const mounted: Mounted[] = []
afterEach(() => {
  for (const item of mounted.splice(0)) {
    try {
      act(() => item.unmount())
    } finally {
      item.container.remove()
    }
  }
  try {
    window.sessionStorage.clear()
  } catch {
    // jsdom in some environments has no storage; nothing to clear.
  }
})

/**
 * Waits until lazy slot components have loaded and rendered, one nested level per
 * pass. `findBy*` gives up after 1 s, and a first chunk import on a loaded machine
 * takes longer; this wait is bounded by `testTimeout` only.
 */
export async function settleLazyContent() {
  let before: string
  do {
    before = document.body.innerHTML
    await act(async () => {
      await vi.dynamicImportSettled()
    })
  } while (document.body.innerHTML !== before)
}

function createRootComponent(initial: (props: Record<string, unknown>) => ReactNode) {
  let render = initial
  const listeners = new Set<() => void>()
  function Root(props: Record<string, unknown>) {
    const current = useSyncExternalStore(
      (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      () => render,
    )
    return current(props)
  }
  return {
    Root,
    set(next: (props: Record<string, unknown>) => ReactNode) {
      render = next
      for (const listener of [...listeners]) listener()
    },
  }
}

export function createSyncSlotsContext(
  rootComponent: (props: Record<string, unknown>) => ReactNode,
  options: SlotHarnessOptions = {},
) {
  const ctx = new Context()
  provideModuleService(ctx)
  Renderer.apply(ctx as never)
  installAbsentSessionScope(ctx)
  coreCatalogPlugin.apply(ctx)
  rootHooksPlugin.apply(ctx)
  ctx.slots.register({ name: 'root', children: SLOT_DECLARATIONS } as never, rootComponent as never)
  for (const plugin of coreFeaturePlugins) plugin.apply(ctx)
  if (options.optional !== false) {
    const disabled = options.disabledPlugins === undefined ? null : new Set(options.disabledPlugins)
    for (const [path, module] of Object.entries(optionalModules)) {
      const id = pluginIdFromPath(path)
      const off = disabled ? disabled.has(id) : optionalDefaults[id] === false
      if (off) continue
      module.apply?.(ctx)
    }
  }
  options.setup?.(ctx)
  return ctx
}

function mountRoot(
  initial: (slotProps: SlotPropsBundle) => ReactNode,
  options: SlotHarnessOptions = {},
) {
  const root = createRootComponent((props) => initial(slotPropsOf(props)))
  const ctx = createSyncSlotsContext((props) => {
    void root
    return root.Root(props)
  }, options)
  const container = document.createElement('div')
  document.body.append(container)
  const renderer = ctx.get('uiRenderer' as never) as { mount(el: HTMLElement): () => void }
  let unmountUi: () => void = () => undefined
  act(() => {
    unmountUi = renderer.mount(container)
  })
  const handle: Mounted & {
    rerender: (ui: ReactElement | ((slotProps: SlotPropsBundle) => ReactNode)) => void
  } = {
    container,
    rerender(ui) {
      act(() => {
        if (typeof ui === 'function') root.set((props) => ui(slotPropsOf(props)))
        else root.set((props) => renderElement(ui, slotPropsOf(props)))
      })
    },
    unmount() {
      act(() => unmountUi())
      unmountUi = () => undefined
      container.remove()
    },
  }
  mounted.push(handle)
  return handle
}

function slotPropsOf(props: Record<string, unknown>): SlotPropsBundle {
  return {
    renderSlot: props.renderSlot as SlotRender,
    useWorkbenchPanels: props.useWorkbenchPanels,
    usePaperPanels: props.usePaperPanels,
    usePurposes: props.usePurposes,
    useCommands: props.useCommands,
    useRoutes: props.useRoutes,
    useSettingsSections: props.useSettingsSections,
  }
}

function renderElement(element: ReactElement, slotProps: SlotPropsBundle): ReactNode {
  if (!isValidElement(element)) return element
  return cloneElement(element as ReactElement<Record<string, unknown>>, { ...slotProps })
}

/** Render a component that consumes slot props, injecting `renderSlot` and catalog hooks. */
export function renderInSlots(ui: ReactElement, options: SlotHarnessOptions = {}) {
  return mountRoot((slotProps) => renderElement(ui, slotProps), options)
}

/** Render an arbitrary tree built from the root slot props. */
export function renderSlotTree(
  render: (slotProps: SlotPropsBundle) => ReactNode,
  options: SlotHarnessOptions = {},
) {
  return mountRoot(render, options)
}
