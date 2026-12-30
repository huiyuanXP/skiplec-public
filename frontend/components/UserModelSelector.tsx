import { Tooltip } from '@/components/ui/Tooltip'
import { useState, useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useFloatingPanel } from '../hooks/useFloatingPanel'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Cpu } from 'lucide-react'
import { ModelSetupLink } from './ModelSetupLink'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { composerToolButton, controlBandButton, controlField, controlQuietButton } from '@/components/ui/controls'
import { useModelPicker, type SelectorPurpose } from '../hooks/useModelPicker'

export { __resetAvailableModelsCache } from '../hooks/useModelPicker'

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
      const buttons = [trigger, ...panel.querySelectorAll<HTMLButtonElement>('button:enabled')]
      const current = buttons.indexOf(event.target as HTMLButtonElement)
      const next = (current + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length
      buttons[next].focus()
    }
  }

  return { isOpen, setIsOpen, triggerRef, panelRef, onKeyDown }
}

interface UserModelSelectorProps {
  purpose: SelectorPurpose
  selectedModel: string
  selectedProvider?: string
  onModelSelect: (modelId: string, provider: string) => void
  /** Called for picker-driven fallback corrections; keeps a saved default untouched. */
  onModelSelectAuto?: (modelId: string, provider: string) => void
  /** Open dropdown upward — use when near the bottom of a scroll container */
  openUpward?: boolean
  /** Keep Tab on the trigger and options while the surrounding dialog owns focus. */
  trapTab?: boolean
  /** Hide the dropdown "Set as default" action where choosing a model already saves the default. */
  showSetDefault?: boolean
  /** Panel headers show the model name or a single icon; composers show a compact name button. */
  variant?: 'default' | 'header' | 'icon' | 'composer'
  /** Render the visual shell for width measurement without opening a menu or loading purpose models. */
  measureOnly?: boolean
  /** Id for the trigger button so a visible label can point at it. */
  id?: string
  disabled?: boolean
  /** Keep the parent-restored model and endpoint pair as-is instead of auto-reselecting a fallback. */
  keepSelection?: boolean
}

export function UserModelSelector({
  purpose,
  selectedModel,
  selectedProvider,
  onModelSelect,
  onModelSelectAuto,
  openUpward,
  trapTab = false,
  showSetDefault = true,
  variant = 'default',
  measureOnly = false,
  id,
  disabled = false,
  keepSelection = false,
}: UserModelSelectorProps) {
  const { t } = useTranslation()
  const picker = useModelPicker({
    purpose,
    selectedModel,
    selectedProvider,
    onModelSelect,
    onModelSelectAuto,
    keepSelection,
    measureOnly,
    showSetDefault,
  })
  const { isOpen, setIsOpen, triggerRef, panelRef, onKeyDown } = usePicker({ trapTab })

  useFloatingPanel({ triggerRef, panelRef, isOpen: isOpen && !measureOnly, openUpward: openUpward ?? variant === 'composer', align: variant === 'composer' ? 'start' : 'end' })

  function handleModelSelect(modelId: string): void {
    const endpointId = picker.endpointFor(modelId)
    if (endpointId) onModelSelect(modelId, endpointId)
    setIsOpen(false)
  }

  useEffect(() => {
    if (disabled) setIsOpen(false)
  }, [disabled])

  const {
    configStatus,
    models,
    label: modelLabel,
    modelName,
    endpointLabel,
    currentEndpointName,
    panelLabel,
    unavailable,
    unavailableNotice,
    defaultInvalidatedNotice,
    emptyLabel,
    pending,
    canSetDefault,
    saving,
    setDefault,
    canRetry,
    retry,
    loadProblem,
  } = picker
  const headerLabelId = useId()

  const panelButtonClass =
    variant === 'icon'
      ? controlBandButton
      : variant === 'composer'
        ? cn(composerToolButton, 'min-w-0 max-w-full')
        : cn(controlQuietButton, 'max-w-full text-xs')
  const panelContent =
    variant === 'icon' ? (
      <Cpu aria-hidden="true" className={unavailable ? 'text-destructive' : undefined} />
    ) : (
      <>
        <span {...contentLabel(modelName)} className="min-w-0 truncate">
          {modelLabel}
        </span>
        <ChevronDown aria-hidden="true" className="text-muted-foreground" />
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
        <span {...contentLabel(modelName)} className="whitespace-nowrap">{modelLabel}</span>
        <span {...contentLabel(currentEndpointName)} className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
          {endpointLabel}
        </span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </span>
    )
  }

  if (configStatus === 'failed') {
    return (
      <div role="alert" className="min-w-0 break-words text-xs text-destructive">
        {loadProblem || t('Failed to load endpoint configuration.')}
        <button type="button" className="ml-2 shrink-0 font-medium underline" onClick={retry}>
          {t('Retry')}
        </button>
      </div>
    )
  }
  if (configStatus === 'loading') {
    return <span role="status" className="truncate text-xs text-muted-foreground">{t('Loading...')}</span>
  }

  const labelledVariant = variant === 'header' || variant === 'composer'
  const trigger =
    variant !== 'default' ? (
      <Tooltip hint={labelledVariant ? endpointLabel : undefined}>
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
    ) : (
      <button
        ref={triggerRef}
        type="button"
        id={id}
        aria-label={t(`${purpose} model`)}
        disabled={disabled}
        className={cn(
          controlField,
          'inline-flex h-9 items-center justify-between text-left disabled:opacity-60',
        )}
        onClick={() => !disabled && setIsOpen(!isOpen)}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span {...contentLabel(modelName)} className="truncate" title={modelName}>
            {modelLabel}
          </span>
          <span {...contentLabel(currentEndpointName)} className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">
            {endpointLabel}
          </span>
        </div>
        <ChevronDown className="ml-2 size-3.5 shrink-0 text-muted-foreground" />
      </button>
    )

  return (
    <div
      className={cn('relative', variant === 'icon' ? 'shrink-0' : 'min-w-0 max-w-full')}
      onKeyDown={onKeyDown}
    >
      {trigger}
      {/* Tooltip reads the button text and adds the endpoint on its own line. */}
      {labelledVariant && <span id={headerLabelId} hidden>{panelLabel}</span>}

      {isOpen && !disabled && (
        <>
          <div role="presentation" className="fixed inset-0 z-10" onClick={() => setIsOpen(false)} />
          {typeof document !== 'undefined' &&
            createPortal(
              <div
                ref={panelRef}
                className="fixed z-[55] flex max-h-[min(32rem,calc(100vh_-_1rem))] w-max min-w-[min(18rem,calc(100vw_-_1rem))] max-w-[min(28rem,calc(100vw_-_1rem))] flex-col overflow-hidden rounded-lg bg-popover shadow-lg ring-1 ring-border"
              >
            {unavailableNotice && (
              <div role="status" className="mx-3 mt-2 break-words text-xs text-destructive">
                {unavailableNotice}
              </div>
            )}
            {defaultInvalidatedNotice && (
              <div
                role="status"
                data-testid="model-default-invalidated"
                className="mx-2 mt-2 shrink-0 rounded-md bg-foreground/[0.04] px-3 py-2 text-xs text-muted-foreground ring-1 ring-inset ring-border"
              >
                {defaultInvalidatedNotice}
              </div>
            )}
            <ul className="min-h-0 flex-1 overflow-y-auto py-1">
              {models.length === 0 ? (
                <li className="px-4 py-2 text-sm text-muted-foreground">
                  {emptyLabel()}
                  {!pending && !loadProblem && (
                    <ModelSetupLink className="ml-1" onBeforeNavigate={() => setIsOpen(false)} />
                  )}
                  {canRetry && (
                    <button
                      type="button"
                      className="ml-2 text-xs font-medium text-foreground underline underline-offset-2"
                      onClick={retry}
                    >
                      {t('Retry')}
                    </button>
                  )}
                </li>
              ) : (
                models.map((model) => (
                  <li key={model.id}>
                    <button
                      type="button"
                      className={cn(
                        'block w-full px-4 py-2 text-left text-sm transition-colors hover:bg-foreground/[0.06] hover:text-foreground',
                        model.isSelected
                          ? 'bg-foreground/10 font-medium text-foreground'
                          : 'text-muted-foreground',
                      )}
                      onClick={() => handleModelSelect(model.id)}
                    >
                      <span className="flex items-start justify-between gap-3">
                        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span {...contentLabel(model.name)} className="min-w-0 break-words">
                            {model.name}
                          </span>
                          {model.isDefault && (
                            <span className="shrink-0 rounded-sm bg-foreground/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                              {t('Default')}
                            </span>
                          )}
                        </span>
                        <span {...contentLabel(model.endpointName)} aria-hidden="true" className="shrink-0 text-xs text-muted-foreground">
                          {model.endpointName}
                        </span>
                      </span>
                    </button>
                  </li>
                ))
              )}
            </ul>
            {canSetDefault && (
              <div className="shrink-0 border-t border-border p-1">
                <Tooltip hint={t('Save as the default model for {{purpose}}', { purpose: picker.purposeLabel })}>
                  <button
                    type="button"
                    aria-label={saving ? t('Saving...') : t('Set as default')}
                    disabled={saving}
                    onClick={() => {
                      void setDefault().then((saved) => {
                        if (saved) setIsOpen(false)
                      })
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-foreground/[0.06] disabled:opacity-50"
                  >
                    {saving ? t('Saving...') : t('Set as default')}
                  </button>
                </Tooltip>
              </div>
            )}
              </div>,
              document.body,
            )}
        </>
      )}
    </div>
  )
}
