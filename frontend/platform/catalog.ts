import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

export interface CatalogItem {
  id: string
}

export interface CatalogSnapshot<T> {
  readonly items: readonly T[]
}

/** Ordered Cordis service for contributions that are not UI slots (purposes, commands, routes). */
export class Catalog<T extends CatalogItem> extends Service {
  private items: T[] = []
  private snapshotValue: CatalogSnapshot<T> = { items: [] }
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context, name: string) {
    super(ctx, name)
  }

  add(item: T): () => void {
    if (this.items.some((entry) => entry.id === item.id)) {
      throw new Error(`${this.name} "${item.id}" is already registered`)
    }
    this.items = [...this.items, item]
    this.publish()
    return () => {
      const next = this.items.filter((entry) => entry !== item)
      if (next.length === this.items.length) return
      this.items = next
      this.publish()
    }
  }

  list(): readonly T[] {
    return this.snapshotValue.items
  }

  get(id: string): T | undefined {
    return this.items.find((item) => item.id === id)
  }

  getSnapshot = (): CatalogSnapshot<T> => this.snapshotValue

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get source(): HostObservable<CatalogSnapshot<T>> {
    return { getSnapshot: this.getSnapshot, subscribe: this.subscribe }
  }

  private publish(): void {
    this.snapshotValue = { items: this.items }
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.error(`${this.name} subscriber failed:`, error)
      }
    }
  }
}
