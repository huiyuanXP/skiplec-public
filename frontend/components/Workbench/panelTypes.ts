import type { ComponentType, ReactNode } from 'react'
import type { PanelId, SlotId } from './workbenchLayout'

/**
 * A panel registered with the workbench: an independent module with an icon, a label and a
 * render function. The layout decides where it sits; the definition decides what it shows.
 */
export interface PanelDefinition {
  id: PanelId
  /** Translated name; also the accessible name of the panel's icon. */
  label: string
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>
  render: () => ReactNode
  /** The icon stays visible but cannot be opened (for example a PDF viewer without a PDF). */
  disabled?: boolean
  /** Tooltip explaining a disabled icon. */
  disabledReason?: string
  /** Stay mounted (hidden) after being shown, so streaming work and drafts survive switching panels. */
  keepAlive?: boolean
  /** The panel renders its own `PanelHeader`; Workbench adds no automatic title row. */
  ownHeader?: boolean
  /** The slot the panel opens in by default; the mobile drawer opens left-slot panels from the left. */
  placement?: SlotId
}
