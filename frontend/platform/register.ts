import type { Context } from '@deepseek-ai/cordis'
import type { SlotMap } from '@deepseek-ai/dsh-client-ui-slots/client'

/** Register a contribution into a declared list slot under the caller's Cordis effect lifetime. */
export function registerSlotContribution<K extends keyof SlotMap & string>(
  ctx: Context,
  name: K,
  options: Record<string, unknown>,
  component: unknown,
  inject?: () => object,
): void {
  ctx.slots.inject(name, () =>
    ctx.slots.register(
      {
        name,
        ...options,
        ...(inject ? { inject } : {}),
      } as never,
      component as never,
    ),
  )
}
