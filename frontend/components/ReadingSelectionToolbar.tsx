import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'
import { MoreHorizontal, Settings2 } from 'lucide-react'
import { Menu, type MenuEntry } from '@/components/ui/Menu'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { HighlightPalette } from '@/components/HighlightPalette'
import { ReadingActionButton } from '@/components/ReadingActionButton'
import { useWorkspaceNavigation } from '@/contexts/WorkspaceExitContext'
import { useToolbarRoving } from '@/hooks/useToolbarRoving'
import type { ReadingSelectionState } from '@/hooks/useReadingSelection'
import type { HighlightColor } from '@/lib/highlightColors'
import {
  READING_ACTIONS,
  executeReadingAction,
  isSecondaryAction,
  toolbarActionsFor,
} from '@/lib/actions/registry'
import type {
  ActionTarget,
  ReadingActionCommands,
  ReadingActionContext,
  ReadingActionDefinition,
  ReadingActionId,
  ReadingPanel,
} from '@/lib/actions/types'
import type { ToolbarPreferences } from '@/lib/toolbarPreferences'
import { settingsSectionUrl } from '@/pages/Settings/settingsRouting'
import { cn } from '@/lib/utils'

interface ReadingSelectionToolbarProps {
  selection: ReadingSelectionState | null
  panel: ReadingPanel
  capabilities: ReadonlySet<ReadingActionId>
  commands: ReadingActionCommands
  preferences: ToolbarPreferences
  highlightColor?: HighlightColor
  target?: ActionTarget
  /** `'escape'` when the keyboard dismissed it; absent for a pointer outside the toolbar. */
  onDismiss: (reason?: 'escape') => void
  ariaLabel?: string
  extraActions?: ReactNode
  shortcutsEnabled?: boolean
}

type FloatingLayout = 'full' | 'icons' | 'collapsed'

function measuredWidth(element: HTMLElement | null): number {
  if (!element) return 0
  const rect = element.getBoundingClientRect()
  return rect.width || element.scrollWidth || element.offsetWidth || 0
}

const measureClass = 'pointer-events-none invisible absolute left-0 top-0 -z-10 flex h-0 w-max items-center gap-0.5 overflow-hidden'
interface SelectionMoreMenuProps {
  anchor: React.RefObject<HTMLButtonElement>
  container: HTMLDivElement | null
  moreActions: readonly ReadingActionDefinition[]
  label: string
  shortcutsEnabled: boolean
  onRun: (action: ReadingActionDefinition) => void
  onClose: (restoreFocus: boolean) => void
}

function SelectionMoreMenu({
  anchor,
  container,
  moreActions,
  label,
  shortcutsEnabled,
  onRun,
  onClose,
}: SelectionMoreMenuProps): JSX.Element {
  const { t } = useTranslation()
  const { navigate } = useWorkspaceNavigation()
  const entries: MenuEntry[] = [
    {
      id: 'customize-toolbar',
      label: t('Customize toolbar…'),
      icon: <Settings2 aria-hidden="true" />,
      onSelect: () => navigate(settingsSectionUrl('reading', 'toolbars')),
    },
    ...moreActions.map((action): MenuEntry => {
      const Icon = action.icon
      return {
        id: action.id,
        label: t(action.label),
        icon: <Icon aria-hidden="true" />,
        hint: shortcutsEnabled ? action.shortcut : undefined,
        onSelect: () => onRun(action),
      }
    }),
  ]
  return <Menu anchor={anchor} label={label} entries={entries} container={container} onClose={onClose} />
}

export function ReadingSelectionToolbar({
  selection,
  panel,
  capabilities,
  commands,
  preferences,
  highlightColor = 'yellow',
  target = 'text',
  onDismiss,
  ariaLabel = 'Selection toolbar',
  extraActions,
  shortcutsEnabled = true,
}: ReadingSelectionToolbarProps): JSX.Element | null {
  const { t } = useTranslation()
  const panelRef = useRef<HTMLDivElement>(null)
  const fullMeasureRef = useRef<HTMLDivElement>(null)
  const iconMeasureRef = useRef<HTMLDivElement>(null)
  const collapsedMeasureRef = useRef<HTMLDivElement>(null)
  const moreTriggerRef = useRef<HTMLButtonElement>(null)
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null)
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window === 'undefined' ? 1440 : window.innerWidth))
  const [layout, setLayout] = useState<FloatingLayout>('full')
  const [menuOpen, setMenuOpen] = useState(false)

  const context: ReadingActionContext = {
    panel,
    surface: 'floating',
    target,
    capabilities,
    commands,
    highlightColor,
    selectionText: selection?.text,
  }
  const allActions = toolbarActionsFor('floating', context, preferences)
  const paletteVisible = allActions.some((action) => action.id === 'highlight')
  const eraserVisible =
    paletteVisible &&
    READING_ACTIONS['erase-highlight'].isEnabled(context) &&
    !preferences.hidden.includes('erase-highlight')
  const primaryActions = allActions.filter((action) => !isSecondaryAction(action, 'floating'))
  const secondaryActions = allActions.filter((action) => isSecondaryAction(action, 'floating'))
  const actionKey = allActions.map((action) => action.id).join(',') + (eraserVisible ? '|e' : '|n')

  useEffect(() => {
    const update = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  useEffect(() => {
    setMenuOpen(false)
  }, [selection])

  useLayoutEffect(() => {
    if (!selection) {
      setCoords(null)
      return
    }
    const panel = panelRef.current
    if (!panel) return
    let cancelled = false
    const reference = {
      getBoundingClientRect: () => selection.rect as unknown as DOMRect,
    }
    const stop = autoUpdate(reference, panel, () => {
      void computePosition(reference, panel, {
        strategy: 'fixed',
        placement: 'top',
        middleware: [offset(10), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y }) => {
        if (!cancelled) setCoords({ top: y, left: x })
      })
    })
    return () => {
      cancelled = true
      stop()
    }
  }, [selection])

  const availableWidth = Math.max(0, viewportWidth - 24)
  const hasSelection = Boolean(selection)
  useLayoutEffect(() => {
    if (availableWidth <= 0) return
    const fullWidth = measuredWidth(fullMeasureRef.current)
    const iconWidth = measuredWidth(iconMeasureRef.current)
    const collapsedWidth = measuredWidth(collapsedMeasureRef.current)
    const next: FloatingLayout =
      fullWidth > 0 && fullWidth <= availableWidth
        ? 'full'
        : iconWidth > 0 && iconWidth <= availableWidth
          ? 'icons'
          : collapsedWidth > 0 && collapsedWidth <= availableWidth
            ? 'collapsed'
            : fullWidth === 0
              ? 'full'
              : 'collapsed'
    setLayout((current) => (current === next ? current : next))
  }, [availableWidth, actionKey, hasSelection, paletteVisible, panel])

  const iconOnly = layout !== 'full'
  const visibleActions = layout === 'collapsed' ? primaryActions : allActions
  const moreActions = layout === 'collapsed' ? secondaryActions : []
  const paletteItemCount = paletteVisible ? 6 + (eraserVisible ? 1 : 0) : 0
  const visibleItemCount = visibleActions.reduce(
    (total, action) => total + (action.id === 'highlight' && paletteVisible ? paletteItemCount : 1),
    0,
  )
  const rovingCount = visibleItemCount + 1
  const roving = useToolbarRoving(rovingCount)

  useEffect(() => {
    if (!selection) return
    const handlePointerDown = (event: PointerEvent) => {
      if (panelRef.current?.contains(event.target as Node)) return
      onDismiss()
    }
    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
  }, [selection, onDismiss])

  useEffect(() => {
    if (!selection) return
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[role="dialog"]')) {
        if (menuOpen) {
          event.preventDefault()
          event.stopPropagation()
          setMenuOpen(false)
          moreTriggerRef.current?.focus()
          return
        }
        event.preventDefault()
        event.stopPropagation()
        onDismiss('escape')
        const focusTarget = selection.focusTarget
        // Focus already inside the reading surface (a note being edited) stays where the reader types.
        if (focusTarget?.isConnected && !focusTarget.contains(document.activeElement)) {
          focusTarget.focus({ preventScroll: true })
        }
        return
      }
      if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
        if (event.defaultPrevented) return
        event.preventDefault()
        panelRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [selection, onDismiss, menuOpen])

  const runCommand = (action: ReadingActionDefinition, color?: HighlightColor) => {
    const commandContext: ReadingActionContext = {
      ...context,
      highlightColor: color ?? highlightColor,
    }
    void Promise.resolve(executeReadingAction(action, commandContext)).catch((error) => {
      console.error('Reading action failed', error)
    })
  }

  if (!selection) return null

  const highlightAction = READING_ACTIONS.highlight
  const eraseAction = READING_ACTIONS['erase-highlight']
  const renderMeasuredItems = (actions: ReadingActionDefinition[], paletteIconOnly: boolean) =>
    actions.map((action) =>
      action.id === 'highlight' && paletteVisible ? (
        <HighlightPalette
          key="highlight-palette"
          showTrigger
          iconOnly={paletteIconOnly}
          showEraser={eraserVisible}
          inert
          preserveSelection
          selected={highlightColor}
          onPickColor={() => undefined}
          onErase={() => undefined}
          showShortcut={shortcutsEnabled}
        />
      ) : (
        <ReadingActionButton
          key={action.id}
          action={action}
          context={context}
          variant="floating"
          iconOnly={paletteIconOnly}
          onActivate={() => undefined}
          rovingProps={{ tabIndex: -1 }}
          showShortcut={shortcutsEnabled}
        />
      ),
    )
  const renderVisibleItems = (actions: ReadingActionDefinition[], paletteIconOnly: boolean) => {
    let itemIndex = 0
    return actions.map((action) => {
      if (action.id === 'highlight' && paletteVisible) {
        const start = itemIndex
        itemIndex += paletteItemCount
        return (
          <HighlightPalette
            key="highlight-palette"
            showTrigger
            iconOnly={paletteIconOnly}
            showEraser={eraserVisible}
            preserveSelection
            selected={highlightColor}
            onTrigger={() => runCommand(highlightAction, highlightColor)}
            onPickColor={(color) => runCommand(highlightAction, color)}
            onErase={eraserVisible ? () => runCommand(eraseAction) : () => undefined}
            itemProps={(index) => roving.itemProps(start + index)}
            showShortcut={shortcutsEnabled}
          />
        )
      }
      const current = itemIndex++
      return (
        <ReadingActionButton
          key={action.id}
          action={action}
          context={context}
          variant="floating"
          iconOnly={paletteIconOnly}
          onActivate={() => runCommand(action)}
          rovingProps={roving.itemProps(current)}
          showShortcut={shortcutsEnabled}
        />
      )
    })
  }

  return createPortal(
    <div
      ref={panelRef}
      role="toolbar"
      aria-label={t(ariaLabel)}
      data-testid="reading-selection-toolbar"
      className={cn(
        'fixed z-[85] flex w-max max-w-[calc(100vw-1rem)] items-center gap-0.5 rounded-xl bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-border',
        !coords && 'invisible',
      )}
      style={{ position: 'fixed', top: coords?.top ?? 0, left: coords?.left ?? 0 }}
      onMouseDownCapture={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={roving.onKeyDown}
    >
      {renderVisibleItems(visibleActions, iconOnly)}
      {extraActions && (
        <div
          data-selection-toolbar-keep-open
          className="flex shrink-0 items-center gap-0.5"
          onKeyDown={(event) => event.stopPropagation()}
        >
          {extraActions}
        </div>
      )}
      <div className="relative shrink-0">
        <Tooltip>
          <button
            ref={moreTriggerRef}
            type="button"
            aria-label={t('More toolbar actions')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-active={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            className={cn(controlBandButton, 'size-8')}
            {...roving.itemProps(visibleItemCount)}
          >
            <MoreHorizontal aria-hidden="true" />
          </button>
        </Tooltip>
        {menuOpen && (
          <SelectionMoreMenu
            anchor={moreTriggerRef}
            container={panelRef.current}
            moreActions={moreActions}
            label={t('More toolbar actions')}
            shortcutsEnabled={shortcutsEnabled}
            onRun={runCommand}
            onClose={(restoreFocus) => {
              setMenuOpen(false)
              if (restoreFocus) moreTriggerRef.current?.focus()
            }}
          />
        )}
      </div>
      <div ref={fullMeasureRef} data-measure="full" aria-hidden="true" className={measureClass}>
        {renderMeasuredItems(allActions, false)}
        <span className={cn(controlBandButton, 'size-8')}>
          <MoreHorizontal aria-hidden="true" />
        </span>
      </div>
      <div ref={iconMeasureRef} data-measure="icons" aria-hidden="true" className={measureClass}>
        {renderMeasuredItems(allActions, true)}
        <span className={cn(controlBandButton, 'size-8')}>
          <MoreHorizontal aria-hidden="true" />
        </span>
      </div>
      <div ref={collapsedMeasureRef} data-measure="collapsed" aria-hidden="true" className={measureClass}>
        {renderMeasuredItems(primaryActions, true)}
        <span className={cn(controlBandButton, 'size-8')}>
          <MoreHorizontal aria-hidden="true" />
        </span>
      </div>
    </div>,
    document.body,
  )
}
