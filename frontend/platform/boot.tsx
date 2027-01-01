import { ClerkProvider } from '@clerk/clerk-react'
import { Context } from '@deepseek-ai/cordis'
import * as Renderer from '@deepseek-ai/dsh-client-ui-renderer'
import { App } from '../App'
import { SLOT_DECLARATIONS } from './slots'
import { coreCatalogPlugin, coreFeaturePlugins, rootHooksPlugin } from './corePlugins'
import { installAbsentSessionScope, provideModuleService } from './modules'
import { startOptionalPlugins } from './optionalPlugins'

export interface BootOptions {
  posthog?: unknown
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
  const loads: Promise<unknown>[] = coreFeaturePlugins.map((plugin) => ctx.plugin(plugin).await())
  loads.push(startOptionalPlugins(ctx))
  await Promise.all(loads)
  const unmount = ((ctx.get('uiRenderer' as never) as unknown) as { mount(el: HTMLElement): () => void }).mount(target)
  return { ctx, unmount }
}
