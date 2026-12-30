import { PAPER_LAYOUT_STORAGE_KEY } from '../../components/Workbench/workbenchLayout'
import type { RouteRenderContext } from '../../platform/routeCatalog'
import type { SlotRender } from '../../platform/slots'

export function paperReaderProps({ renderSlot, usePaperPanels }: { renderSlot: SlotRender; usePaperPanels: unknown }) {
  return { renderSlot, usePaperPanels: usePaperPanels as RouteRenderContext['usePaperPanels'] }
}

let mountedReader: { unmount: () => void } | undefined

export function trackPaperReader<T extends { unmount: () => void }>(view: T): T {
  mountedReader = view
  return view
}

export function unmountPaperReader() {
  mountedReader?.unmount()
  mountedReader = undefined
}

export const ALL_PAPER_PANELS = ['files', 'pdf', 'figures', 'notes', 'chat'] as const
export type PaperPanelId = (typeof ALL_PAPER_PANELS)[number]

export interface StoredPanelSlot {
  panels: string[]
  view: { kind: string; panel?: string; panels?: [string, string]; ratio?: number }
  collapsed: boolean
  size: number | null
}

export interface StoredPaperLayout {
  version: number
  slots: Record<'left' | 'right' | 'top', StoredPanelSlot>
}

export function clearPaperLayoutStorage(): void {
  window.localStorage.removeItem(PAPER_LAYOUT_STORAGE_KEY)
}

export function storedPaperLayoutRaw(): string | null {
  return window.localStorage.getItem(PAPER_LAYOUT_STORAGE_KEY)
}

export function storedPaperLayout(): StoredPaperLayout {
  const raw = storedPaperLayoutRaw()
  if (!raw) throw new Error('No stored paper layout')
  return JSON.parse(raw) as StoredPaperLayout
}

export function writePaperLayout(layout: string | Record<string, unknown>): void {
  window.localStorage.setItem(
    PAPER_LAYOUT_STORAGE_KEY,
    typeof layout === 'string' ? layout : JSON.stringify(layout),
  )
}

export function setPaperViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  })
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const maxWidthMatch = /max-width:\s*(\d+)px/.exec(query)
      const maxWidth = maxWidthMatch ? Number(maxWidthMatch[1]) : Number.POSITIVE_INFINITY
      return {
        matches: width <= maxWidth,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }
    },
  })
}

export function paperPanelIcon(panel: PaperPanelId): HTMLElement {
  const icon = document.querySelector<HTMLElement>(`[data-panel-icon="${panel}"]`)
  if (!icon) throw new Error(`No panel icon for ${panel}`)
  return icon
}

export function panelSection(panel: PaperPanelId): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-panel="${panel}"]`)
}

export function visibleDesktopPanels(): PaperPanelId[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-slot] [data-panel]'))
    .filter((section) => !section.hidden && !section.closest('[hidden]'))
    .map((section) => section.dataset.panel as PaperPanelId)
}

export async function showDesktopPanel(
  user: { click: (element: Element) => Promise<void> },
  panel: PaperPanelId,
): Promise<void> {
  const icon = paperPanelIcon(panel)
  if (icon.getAttribute('aria-pressed') !== 'true') await user.click(icon)
}
