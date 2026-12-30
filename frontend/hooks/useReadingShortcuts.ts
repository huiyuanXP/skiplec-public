import { useEffect, useMemo, useRef, type RefObject } from 'react'
import { toolbarActionsFor } from '../lib/actions/registry'
import type { ReadingActionCommands, ReadingActionContext, ReadingActionId, ReadingPanel } from '../lib/actions/types'
import type { ToolbarPreferences } from '../lib/toolbarPreferences'

interface ReadingShortcutOptions {
  enabled: boolean
  panel: ReadingPanel
  activeTool: ReadingActionId
  onToolChange: (tool: ReadingActionId) => void
  capabilities: ReadonlySet<ReadingActionId>
  commands: ReadingActionCommands
  preferences: ToolbarPreferences
  iframe?: RefObject<HTMLIFrameElement | null>
  frameKey?: string | number | null
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const element = target as {
    closest?: (selector: string) => Element | null
    isContentEditable?: boolean
  }
  if (typeof element.closest === 'function' && element.closest('input, textarea, select, [contenteditable]')) return true
  return element.isContentEditable === true
}

function hasOpenDialog(target: EventTarget | null): boolean {
  if (document.querySelector('[role="dialog"]')) return true
  const ownerDocument = (target as { ownerDocument?: Document | null } | null)?.ownerDocument
  return Boolean(ownerDocument && ownerDocument !== document && ownerDocument.querySelector('[role="dialog"]'))
}

export function useReadingShortcuts({
  enabled,
  panel,
  activeTool,
  onToolChange,
  capabilities,
  commands,
  preferences,
  iframe,
  frameKey,
}: ReadingShortcutOptions): void {
  const commandsRef = useRef(commands)
  commandsRef.current = commands
  const context: ReadingActionContext = useMemo(
    () => ({ panel, surface: 'top', target: null, capabilities, commands: commandsRef.current }),
    [capabilities, panel],
  )
  const actions = useMemo(
    () =>
      toolbarActionsFor('top', context, preferences).filter(
        (action) => action.kind === 'tool' && typeof action.shortcut === 'string' && action.shortcut.length === 1,
      ),
    [context, preferences],
  )

  useEffect(() => {
    if (!enabled) return undefined
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key.length !== 1 || isEditableTarget(event.target)) return
      if (hasOpenDialog(event.target)) return
      const action = actions.find((candidate) => candidate.shortcut?.toLowerCase() === event.key.toLowerCase())
      if (!action) return
      event.preventDefault()
      onToolChange(action.id === activeTool && action.id !== 'select' ? 'select' : action.id)
    }
    const listen = (targetDocument: Document) => {
      targetDocument.addEventListener('keydown', handleKeyDown)
      return () => targetDocument.removeEventListener('keydown', handleKeyDown)
    }
    const unbindParent = listen(document)
    const frame = iframe?.current
    if (!frame) return unbindParent
    let unbindFrame: (() => void) | undefined
    const bindFrame = () => {
      unbindFrame?.()
      unbindFrame = undefined
      try {
        const frameDocument = frame.contentDocument ?? frame.contentWindow?.document
        if (!frameDocument || frameDocument === document) return
        unbindFrame = listen(frameDocument)
      } catch {
        // Cross-origin frames do not expose their document for shortcut handling.
      }
    }
    bindFrame()
    frame.addEventListener('load', bindFrame)
    return () => {
      frame.removeEventListener('load', bindFrame)
      unbindFrame?.()
      unbindParent()
    }
  }, [actions, activeTool, enabled, frameKey, iframe, onToolChange])
}
