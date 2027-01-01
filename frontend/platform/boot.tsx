import { ClerkProvider } from '@clerk/clerk-react'
import { Context, type Plugin } from '@deepseek-ai/cordis'
import * as Renderer from '@deepseek-ai/dsh-client-ui-renderer'
import { App } from '../App'
import { SLOT_DECLARATIONS } from './slots'
import { coreCatalogPlugin, coreFeaturePlugins, rootHooksPlugin } from './corePlugins'
import { installAbsentSessionScope, provideModuleService } from './modules'

export const PLUGINS_DISABLED_STORAGE_KEY = 'skiplec.plugins.disabled'

interface OptionalPlugin {
  name?: string
  inject?: string[]
  apply?: (ctx: Context) => void
  disabled?: () => void
}

const optionalPluginLoaders = import.meta.glob<OptionalPlugin & { default?: OptionalPlugin }>('../../plugins/*/client.tsx')

export function pluginIdFromPath(path: string): string {
  const match = /\/plugins\/([^/]+)\/client\.tsx$/.exec(path)
  return match?.[1] ?? path
}

export function readDisabledPlugins(): string[] {
  try {
    const raw = window.localStorage.getItem(PLUGINS_DISABLED_STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function optionalPluginIds(): string[] {
  return Object.keys(optionalPluginLoaders).map(pluginIdFromPath).sort()
}

export interface BootOptions {
  posthog?: unknown
  disabledPlugins?: readonly string[]
}

export async function bootClient(target: HTMLElement, options: BootOptions = {}) {
  const ctx = new Context()
  provideModuleService(ctx)
  await ctx.plugin({ name: 'ui-renderer', inject: [...Renderer.inject], apply: Renderer.apply }).await()
  installAbsentSessionScope(ctx)
  await ctx.plugin(coreCatalogPlugin).await()
  await ctx.plugin(rootHooksPlugin).await()
  const clerkKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined
  const clerkJsUrl = import.meta.env.VITE_CLERK_JS_URL as string | undefined
  await ctx.plugin({
    name: 'skiplec-root',
    inject: ['slots'],
    apply(rootCtx: Context) {
      rootCtx.slots.register(
        { name: 'root', children: SLOT_DECLARATIONS } as never,
        ((props: Record<string, unknown>) => {
          const app = (
            <App
              posthog={options.posthog as never}
              renderSlot={props.renderSlot as never}
              useWorkbenchPanels={props.useWorkbenchPanels as never}
              usePaperPanels={props.usePaperPanels as never}
              usePurposes={props.usePurposes as never}
              useCommands={props.useCommands as never}
              useRoutes={props.useRoutes as never}
              useSettingsSections={props.useSettingsSections as never}
            />
          )
          if (!clerkKey) return app
          return (
            <ClerkProvider
              publishableKey={clerkKey}
              clerkJSUrl={clerkJsUrl}
              afterSignOutUrl="/"
              signInUrl="/login"
              signUpUrl="/login?mode=signup"
            >
              {app}
            </ClerkProvider>
          )
        }) as never,
      )
    },
  }).await()
  const disabled = new Set(options.disabledPlugins ?? readDisabledPlugins())
  const loads: Promise<unknown>[] = coreFeaturePlugins.map((plugin) => ctx.plugin(plugin).await())
  for (const [path, loader] of Object.entries(optionalPluginLoaders)) {
    const id = pluginIdFromPath(path)
    loads.push(
      (async () => {
        try {
          const loaded = await loader()
          if (disabled.has(id)) {
            const plugin = loaded.disabled ? loaded : loaded.default
            plugin?.disabled?.()
            return
          }
          if (typeof loaded.apply === 'function') {
            const plugin: Plugin<void> = {
              name: loaded.name ?? id,
              inject: loaded.inject,
              apply: loaded.apply,
            }
            await ctx.plugin(plugin).await()
          }
        } catch (error) {
          console.warn(`Optional client plugin "${id}" failed to load`, error)
        }
      })(),
    )
  }
  await Promise.all(loads)
  const unmount = ((ctx.get('uiRenderer' as never) as unknown) as { mount(el: HTMLElement): () => void }).mount(target)
  return { ctx, unmount }
}
