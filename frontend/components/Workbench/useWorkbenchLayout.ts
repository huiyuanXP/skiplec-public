import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PanelLayoutMeta } from '../../platform/workbenchPanels'
import {
  layoutReducer,
  parseStoredLayout,
  serializeLayout,
  shownLayout,
  type LayoutAction,
  type PanelId,
  type WorkbenchLayout,
} from './workbenchLayout'

const NO_HIDDEN_PANELS: readonly PanelId[] = []

function readStoredLayout(storageKey: string, panels: readonly PanelLayoutMeta[]): WorkbenchLayout {
  try {
    return parseStoredLayout(window.localStorage.getItem(storageKey), panels)
  } catch {
    return parseStoredLayout(null, panels)
  }
}

export interface WorkbenchLayoutHandle {
  /** The layout on screen: the saved layout with panels that have no content giving way. */
  layout: WorkbenchLayout
  /** Apply an action to the saved layout and return that saved layout. */
  dispatch: (action: LayoutAction) => WorkbenchLayout
  /** The latest layout on screen, readable from callbacks without re-subscribing. */
  getLayout: () => WorkbenchLayout
  /** The latest saved layout, including panels hidden by the current document. */
  getSavedLayout: () => WorkbenchLayout
}

/**
 * Layout state persisted to localStorage on this device. `hidden` names panels without content
 * in the current document (PDF or Video); the saved layout is only written by user actions, while the
 * layout callers render is derived from it and the hidden panels.
 */
export function useWorkbenchLayout(
  storageKey: string,
  panels: readonly PanelLayoutMeta[],
  hidden: readonly PanelId[] = NO_HIDDEN_PANELS,
): WorkbenchLayoutHandle {
  const [savedLayout, setSavedLayout] = useState<WorkbenchLayout>(() => readStoredLayout(storageKey, panels))
  const savedRef = useRef(savedLayout)
  const shown = useMemo(() => shownLayout(savedLayout, hidden), [savedLayout, hidden])
  const shownRef = useRef(shown)
  shownRef.current = shown
  // Content availability changes only what is shown; it must not change the identity of `dispatch`,
  // so effects that react to a URL panel do not re-run when a manifest arrives.
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden

  const dismissUndo = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => dismissUndo.current?.(), [])

  const dispatch = useCallback(
    (action: LayoutAction) => {
      const previous = savedRef.current
      const next = layoutReducer(previous, action, panels, hiddenRef.current)
      if (next !== previous) {
        dismissUndo.current?.()
        dismissUndo.current = action.type === 'reset' ? action.offerUndo?.(previous) : undefined
      }
      savedRef.current = next
      shownRef.current = shownLayout(next, hiddenRef.current)
      setSavedLayout(next)
      return next
    },
    [panels],
  )
  const getLayout = useCallback(() => shownRef.current, [])
  const getSavedLayout = useCallback(() => savedRef.current, [])

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, serializeLayout(savedLayout))
    } catch (error) {
      // Storage can be full or blocked; the layout still works for this session.
      console.warn('Could not save the workbench layout', error)
    }
  }, [storageKey, savedLayout])

  return { layout: shown, dispatch, getLayout, getSavedLayout }
}
