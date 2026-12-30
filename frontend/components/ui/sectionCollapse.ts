import { createContext } from 'react'

export interface SectionCollapse {
  /** False for the only section on a page: its heading stays plain. */
  collapsible: boolean
  collapsed: boolean
  setCollapsed: (collapsed: boolean) => void
  /** Changes each time a link points at this section; null while none does. */
  revealKey: string | null
  onReveal: (section: HTMLElement, control: HTMLElement) => void
}

export const SectionCollapseContext = createContext<SectionCollapse | null>(null)

export type SectionNoticeKind = 'unsaved' | 'failed'
export const SectionNoticeContext = createContext<((kind: SectionNoticeKind) => () => void) | null>(null)
