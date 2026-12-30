import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MoreHorizontal } from 'lucide-react'
import { Menu, type MenuEntry } from '@/components/ui/Menu'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { useToolbarRoving } from '@/hooks/useToolbarRoving'
import { HighlightPalette, type HighlightToolChoice } from '@/components/HighlightPalette'
import { ReadingActionButton } from '@/components/ReadingActionButton'
import { INTERNAL_ACTION_IDS, executeReadingAction, isSecondaryAction, toolbarActionsFor } from '@/lib/actions/registry'
import type {
  ActionTarget,
  ReadingActionCommands,
  ReadingActionContext,
  ReadingActionDefinition,
  ReadingActionId,
  ReadingPanel,
} from '@/lib/actions/types'
import type { ToolbarPreferences } from '@/lib/toolbarPreferences'
import { cn } from '@/lib/utils'

interface PanelToolbarProps {
  ariaLabel: string
  panel: ReadingPanel
  activeTool: ReadingActionId
  onToolChange: (tool: ReadingActionId) => void
  highlightChoice: HighlightToolChoice
  onHighlightChoiceChange: (choice: HighlightToolChoice) => void
  commands: ReadingActionCommands
  capabilities: ReadonlySet<ReadingActionId>
  preferences: ToolbarPreferences
  target?: ActionTarget | null
  selectionText?: string
  shortcutsEnabled?: boolean
}

type ToolbarLayoutMode = 'full' | 'icons' | 'collapsed'

function measuredWidth(element: HTMLElement | null): number {
  if (!element) return 0
  const rect = element.getBoundingClientRect()
  return rect.width || element.scrollWidth || element.offsetWidth || 0
}

function useAvailableWidth(containerRef: React.RefObject<HTMLDivElement>): number {
  const [width, setWidth] = useState(0)

  useLayoutEffect(() => {
    const element = containerRef.current
    if (!element) return
    const read = () => {
      const rect = element.getBoundingClientRect()
      setWidth(rect.width || element.clientWidth || 0)
    }
    read()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read)
      return () => window.removeEventListener('resize', read)
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      const next = entry?.contentRect.width || element.clientWidth
      setWidth((current) => (Math.abs(current - next) < 0.5 ? current : next))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [containerRef])

  return width
}

function hiddenMeasureClass(): string {
  return 'pointer-events-none invisible absolute left-0 top-0 -z-10 flex h-0 w-max items-center gap-0.5 overflow-hidden'
}

export function PanelToolbar({
  ariaLabel,
  panel,
  activeTool,
  onToolChange,
  highlightChoice,
  onHighlightChoiceChange,
  commands,
  capabilities,
  preferences,
  target = null,
  selectionText,
  shortcutsEnabled = true,
}: PanelToolbarProps): JSX.Element {
  const { t } = useTranslation()
  const rootRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const fullMeasureRef = useRef<HTMLDivElement>(null)
  const iconMeasureRef = useRef<HTMLDivElement>(null)
  const paletteRef = useRef<HTMLDivElement>(null)
  const moreTriggerRef = useRef<HTMLButtonElement>(null)
  const [layoutMode, setLayoutMode] = useState<ToolbarLayoutMode>('full')
  const [paletteFloating, setPaletteFloating] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const availableWidth = useAvailableWidth(rootRef)

  const context: ReadingActionContext = {
    panel,
    surface: 'top',
    target,
    capabilities,
    commands,
    highlightColor: highlightChoice === 'eraser' ? undefined : highlightChoice,
    selectionText,
  }
  const allTools = toolbarActionsFor('top', context, preferences).filter(
    (action) => action.kind === 'tool' && !INTERNAL_ACTION_IDS.has(action.id) && !action.positionFixed,
  )
  const toolKey = allTools.map((action) => action.id).join(',')
  const collapsedTools = allTools.filter((action) => !isSecondaryAction(action, 'top') || action.id === activeTool)
  const hiddenSecondary = allTools.filter((action) => isSecondaryAction(action, 'top') && action.id !== activeTool)
  const paletteVisible = activeTool === 'highlight' && allTools.some((action) => action.id === 'highlight')
  const eraserVisible =
    paletteVisible && capabilities.has('erase-highlight') && !preferences.hidden.includes('erase-highlight')

  useLayoutEffect(() => {
    if (availableWidth <= 0) {
      setLayoutMode('full')
      return
    }
    const fullWidth = measuredWidth(fullMeasureRef.current)
    const iconWidth = measuredWidth(iconMeasureRef.current)
    const paletteWidth = paletteVisible ? measuredWidth(paletteRef.current) : 0
    const next: ToolbarLayoutMode =
      fullWidth > 0 && fullWidth + paletteWidth <= availableWidth
        ? 'full'
        : iconWidth > 0 && iconWidth + paletteWidth <= availableWidth
          ? 'icons'
          : 'collapsed'
    setLayoutMode((current) => (current === next ? current : next))
  }, [availableWidth, toolKey, activeTool, paletteVisible, eraserVisible, highlightChoice])

  useLayoutEffect(() => {
    if (!paletteVisible) {
      setPaletteFloating(false)
      return
    }
    const trackWidth = measuredWidth(trackRef.current)
    const paletteWidth = measuredWidth(paletteRef.current)
    setPaletteFloating(trackWidth > 0 && paletteWidth > 0 && trackWidth + paletteWidth > availableWidth)
  }, [availableWidth, layoutMode, paletteVisible, eraserVisible, toolKey, activeTool, highlightChoice])

  const iconOnly = layoutMode !== 'full'
  const visibleTools = layoutMode === 'collapsed' ? collapsedTools : allTools
  const moreTools = layoutMode === 'collapsed' ? hiddenSecondary : []
  const rovingCount = visibleTools.length + (moreTools.length > 0 ? 1 : 0)
  const roving = useToolbarRoving(rovingCount)

  useEffect(() => {
    if (layoutMode !== 'collapsed' || moreTools.length === 0) setMenuOpen(false)
  }, [layoutMode, moreTools.length])

  const activate = (action: ReadingActionDefinition) => {
    if (action.kind === 'tool') {
      if (action.id === 'highlight' && activeTool === 'highlight' && highlightChoice === 'eraser') {
        onHighlightChoiceChange('yellow')
      }
      onToolChange(action.id === activeTool ? 'select' : action.id)
      return
    }
    void Promise.resolve(executeReadingAction(action, context)).catch((error) => {
      console.error('Reading action failed', error)
    })
  }

  return (
    <div ref={rootRef} data-testid="panel-toolbar-root" className="relative flex min-w-0 flex-1 items-center gap-1">
      <div
        ref={trackRef}
        role="toolbar"
        aria-label={t(ariaLabel)}
        data-testid="panel-toolbar"
        className="flex min-w-0 flex-nowrap items-center overflow-hidden"
        onKeyDown={roving.onKeyDown}
      >
        {visibleTools.map((action, index) => (
          <ReadingActionButton
            key={action.id}
            action={action}
            label={action.shortLabel ?? action.label}
            context={context}
            variant="top"
            iconOnly={iconOnly}
            pressed={activeTool === action.id}
            onActivate={() => activate(action)}
            rovingProps={roving.itemProps(index)}
            showShortcut={shortcutsEnabled}
          />
        ))}
        {moreTools.length > 0 && (
          <>
            <Tooltip>
              <button
                ref={moreTriggerRef}
                type="button"
                aria-label={t('More tools')}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                data-active={menuOpen}
                onClick={() => setMenuOpen((open) => !open)}
                className={cn(controlBandButton, 'size-8')}
                {...roving.itemProps(visibleTools.length)}
              >
                <MoreHorizontal aria-hidden="true" />
              </button>
            </Tooltip>
            {menuOpen && (
              <Menu
                anchor={moreTriggerRef}
                label={t('More tools')}
                entries={moreTools.map((action): MenuEntry => {
                  const Icon = action.icon
                  return {
                    id: action.id,
                    label: t(action.shortLabel ?? action.label),
                    icon: <Icon aria-hidden="true" />,
                    checked: activeTool === action.id,
                    hint: shortcutsEnabled ? action.shortcut : undefined,
                    onSelect: () => activate(action),
                  }
                })}
                onClose={(restoreFocus) => {
                  setMenuOpen(false)
                  if (restoreFocus) moreTriggerRef.current?.focus()
                }}
              />
            )}
          </>
        )}
      </div>
      {paletteVisible && (
        <div
          ref={paletteRef}
          data-measure="palette"
          className={
            paletteFloating
              ? 'absolute left-0 top-full z-50 mt-1 rounded-lg bg-popover p-1 shadow-lg ring-1 ring-border'
              : undefined
          }
        >
          <HighlightPalette
            selected={highlightChoice}
            onPickColor={(color) => onHighlightChoiceChange(color)}
            onErase={() => onHighlightChoiceChange('eraser')}
            preserveSelection
            showEraser={eraserVisible}
            showShortcut={shortcutsEnabled}
            className="rounded-none bg-transparent p-0"
          />
        </div>
      )}
      <div ref={fullMeasureRef} data-measure="full" aria-hidden="true" className={hiddenMeasureClass()}>
        {allTools.map((action) => (
          <ReadingActionButton
            key={action.id}
            action={action}
            label={action.shortLabel ?? action.label}
            context={context}
            variant="top"
            onActivate={() => undefined}
            rovingProps={{ tabIndex: -1 }}
            showShortcut={shortcutsEnabled}
          />
        ))}
      </div>
      <div ref={iconMeasureRef} data-measure="icons" aria-hidden="true" className={hiddenMeasureClass()}>
        {allTools.map((action) => (
          <ReadingActionButton
            key={action.id}
            action={action}
            label={action.shortLabel ?? action.label}
            context={context}
            variant="top"
            iconOnly
            onActivate={() => undefined}
            rovingProps={{ tabIndex: -1 }}
            showShortcut={shortcutsEnabled}
          />
        ))}
      </div>
    </div>
  )
}
