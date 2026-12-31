import { Tooltip } from '@/components/ui/Tooltip'
import { useState, useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useFloatingPanel } from '../hooks/useFloatingPanel'
import { ChevronDown, Cpu } from 'lucide-react'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { composerToolButton, controlBandButton, controlField, controlQuietButton } from '@/components/ui/controls'
import { ModelPickerPanel } from './ModelPickerPanel'
import { useModelPicker, type SelectorPurpose } from '../hooks/useModelPicker'
import { useOptionalModelCatalog } from '../contexts/ModelCatalogContext'
import { findSource } from '../lib/modelCatalog'

export function usePicker({ trapTab }: { trapTab: boolean }) {
  const [isOpen, setIsOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  function onKeyDown(event: React.KeyboardEvent): void {
    const trigger = triggerRef.current
    const panel = panelRef.current
    if (!isOpen || !trigger || !panel || event.defaultPrevented || event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setIsOpen(false)
      trigger.focus()
    } else if (event.key === 'Tab' && trapTab) {
      // A portaled panel is outside the dialog's native tab order.
      event.preventDefault()
      const focusables = [trigger, ...panel.querySelectorAll<HTMLElement>('button:enabled, input:enabled')]
      const current = focusables.indexOf(event.target as HTMLElement)
      const next = (current + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length
      focusables[next].focus()
    }
  }

  return { isOpen, setIsOpen, triggerRef, panelRef, onKeyDown }
}

interface UserModelSelectorProps {
  purpose: SelectorPurpose
  selectedModel: string
  selectedProvider?: string
  selectedThinking?: string
  onModelSelect: (modelId: string, provider: string) => void
  /** Open dropdown upward — use when near the bottom of a scroll container */
  openUpward?: boolean
  /** Keep Tab on the trigger and options while the surrounding dialog owns focus. */
  trapTab?: boolean
  /** Hide the dropdown "Set as default" action where choosing a model already saves the default. */
  showSetDefault?: boolean
  /** Offer only Endpoint sources, for an API writer that must not spend an Agent login quota. */
  endpointsOnly?: boolean
  /** Panel headers show the model name or a single icon; composers show a compact name button. */
  variant?: 'default' | 'header' | 'icon' | 'composer'
  /** Render the visual shell for width measurement without opening a menu. */
  measureOnly?: boolean
  /** Id for the trigger button so a visible label can point at it. */
  id?: string
  disabled?: boolean
}

export function UserModelSelector({
  purpose,
  selectedModel,
  selectedProvider,
  selectedThinking,
  onModelSelect,
  openUpward,
  trapTab = false,
  showSetDefault = true,
  endpointsOnly = false,
  variant = 'default',
  measureOnly = false,
  id,
  disabled = false,
}: UserModelSelectorProps) {
  const picker = useModelPicker({ purpose, selectedModel, selectedProvider, selectedThinking, showSetDefault })
  const catalog = useOptionalModelCatalog()
  const visiblePicker = endpointsOnly
    ? {
        ...picker,
        groups: picker.groups.filter(
          (group) => findSource(catalog?.sources ?? [], group.source)?.kind === 'endpoint',
        ),
      }
    : picker
  const { isOpen, setIsOpen, triggerRef, panelRef, onKeyDown } = usePicker({ trapTab })

  useFloatingPanel({ triggerRef, panelRef, isOpen: isOpen && !measureOnly, openUpward: openUpward ?? variant === 'composer', align: variant === 'composer' ? 'start' : 'end' })

  useEffect(() => {
    if (disabled) setIsOpen(false)
  }, [disabled, setIsOpen])

  const { label, modelName, sourceLabel, panelLabel, unavailable } = visiblePicker
  const headerLabelId = useId()

  function closePanel(): void {
    setIsOpen(false)
    triggerRef.current?.focus()
  }

  const panelButtonClass =
    variant === 'icon'
      ? controlBandButton
      : variant === 'composer'
        ? cn(composerToolButton, 'min-w-0 max-w-full', unavailable && 'text-destructive')
        : cn(controlQuietButton, 'max-w-full text-xs')

  const chevron = (
    <ChevronDown
      aria-hidden="true"
      className={cn('shrink-0', unavailable ? 'text-destructive' : 'text-muted-foreground')}
    />
  )

  const panelContent =
    variant === 'icon' ? (
      <Cpu aria-hidden="true" className={unavailable ? 'text-destructive' : undefined} />
    ) : variant === 'composer' ? (
      <>
        <span {...contentLabel(modelName)} className="min-w-0 truncate">
          {label}
        </span>
        {!unavailable && sourceLabel && (
          <span
            {...contentLabel(sourceLabel)}
            data-composer-source=""
            className="min-w-0 max-w-24 shrink truncate text-[10px] font-normal text-muted-foreground"
          >
            {sourceLabel}
          </span>
        )}
        {chevron}
      </>
    ) : (
      <>
        <span {...contentLabel(modelName)} className="min-w-0 truncate">
          {label}
        </span>
        {chevron}
      </>
    )

  if (measureOnly) {
    if (variant !== 'default') {
      return (
        <span aria-hidden="true" className={panelButtonClass}>
          {panelContent}
        </span>
      )
    }
    return (
      <span aria-hidden="true" className={cn(controlField, 'inline-flex h-9 w-max items-center gap-2 text-left')}>
        <span {...contentLabel(modelName)} className="whitespace-nowrap">
          {label}
        </span>
        {sourceLabel && (
          <span {...contentLabel(sourceLabel)} className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
            {sourceLabel}
          </span>
        )}
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </span>
    )
  }

  const labelledVariant = variant === 'header' || variant === 'composer'
  const trigger =
    variant === 'default' ? (
      <button
        ref={triggerRef}
        type="button"
        id={id}
        aria-label={panelLabel}
        disabled={disabled}
        className={cn(
          controlField,
          'inline-flex h-9 items-center justify-between text-left disabled:opacity-60',
          unavailable && 'text-destructive',
        )}
        onClick={() => !disabled && setIsOpen(!isOpen)}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            {...contentLabel(modelName)}
            className={cn('min-w-0 truncate', !unavailable && 'text-foreground')}
            title={modelName}
          >
            {label}
          </span>
          {sourceLabel && !unavailable && (
            <span
              {...contentLabel(sourceLabel)}
              className="max-w-24 shrink-0 truncate text-xs text-muted-foreground"
            >
              {sourceLabel}
            </span>
          )}
        </div>
        <ChevronDown
          className={cn('ml-2 size-3.5 shrink-0', unavailable ? 'text-destructive' : 'text-muted-foreground')}
        />
      </button>
    ) : (
      <Tooltip hint={labelledVariant ? sourceLabel || undefined : undefined}>
        <button
          ref={triggerRef}
          type="button"
          id={id}
          aria-label={variant === 'icon' ? panelLabel : undefined}
          aria-labelledby={labelledVariant ? headerLabelId : undefined}
          disabled={disabled}
          className={panelButtonClass}
          onClick={() => !disabled && setIsOpen(!isOpen)}
        >
          {panelContent}
        </button>
      </Tooltip>
    )

  return (
    <div
      className={cn('relative', variant === 'icon' ? 'shrink-0' : 'min-w-0 max-w-full')}
      onKeyDown={onKeyDown}
    >
      {trigger}
      {/* Tooltip reads the button text and adds the source on its own line. */}
      {labelledVariant && (
        <span id={headerLabelId} hidden>
          {panelLabel}
        </span>
      )}

      {isOpen && !disabled && (
        <>
          <div role="presentation" className="fixed inset-0 z-10" onClick={closePanel} />
          {typeof document !== 'undefined' &&
            createPortal(
              <div
                ref={panelRef}
                className="fixed z-[55] flex max-h-[min(32rem,calc(100vh_-_1rem))] w-[min(22rem,calc(100vw_-_1rem))] flex-col overflow-hidden rounded-lg bg-popover shadow-lg ring-1 ring-border"
              >
                <ModelPickerPanel
                  picker={visiblePicker}
                  showSetDefault={showSetDefault}
                  onSelect={(model, source) => {
                    onModelSelect(model, source)
                    closePanel()
                  }}
                  onClose={closePanel}
                />
              </div>,
              document.body,
            )}
        </>
      )}
    </div>
  )
}
