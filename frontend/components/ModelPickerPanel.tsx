import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Search } from 'lucide-react'
import { contentLabel } from '@/lib/contentLabel'
import { explainError } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { controlFieldInner, controlFieldShell } from '@/components/ui/controls'
import { ModelSetupLink } from './ModelSetupLink'
import type { ModelPicker, ModelPickerGroup, ModelPickerOption } from '../hooks/useModelPicker'

export interface ModelPickerPanelProps {
  picker: ModelPicker
  onSelect: (model: string, source: string) => void
  onClose: () => void
  showSetDefault: boolean
}

/** Search, grouped model choices and the footer actions of the model picker popup. */
export function ModelPickerPanel({
  picker,
  onSelect,
  onClose,
  showSetDefault,
}: ModelPickerPanelProps): JSX.Element {
  const { t } = useTranslation()
  const baseId = useId()
  const listboxId = `${baseId}-listbox`
  const inputRef = useRef<HTMLInputElement>(null)
  const optionRefs = useRef(new Map<string, HTMLElement>())
  const lastQueryRef = useRef(picker.query)
  const [activeKey, setActiveKey] = useState<string | null>(null)

  const navigable = useMemo(
    () =>
      picker.groups.flatMap((group) =>
        group.reason ? [] : group.models.filter((option) => option.reason === null),
      ),
    [picker.groups],
  )

  useEffect(() => {
    if (picker.status === 'ready') inputRef.current?.focus()
  }, [picker.status])

  useEffect(() => {
    const queryChanged = lastQueryRef.current !== picker.query
    lastQueryRef.current = picker.query
    setActiveKey((current) => {
      if (queryChanged) return navigable[0]?.key ?? null
      if (current && navigable.some((option) => option.key === current)) return current
      return navigable.find((option) => option.isSelected)?.key ?? navigable[0]?.key ?? null
    })
  }, [navigable, picker.query])

  const activeOption = activeKey ? navigable.find((option) => option.key === activeKey) ?? null : null
  const optionDomId = (key: string): string => `${baseId}-option-${encodeURIComponent(key)}`
  const activeDomId = activeOption ? optionDomId(activeOption.key) : undefined

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (picker.query) {
        picker.setQuery('')
        setActiveKey(null)
      } else {
        onClose()
      }
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (navigable.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      const current = navigable.findIndex((option) => option.key === activeKey)
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const next =
        current < 0
          ? delta > 0
            ? 0
            : navigable.length - 1
          : (current + delta + navigable.length) % navigable.length
      const target = navigable[next]
      setActiveKey(target.key)
      optionRefs.current.get(target.key)?.scrollIntoView?.({ block: 'nearest' })
      return
    }
    if (event.key === 'Enter') {
      const option = activeKey ? navigable.find((entry) => entry.key === activeKey) : undefined
      if (!option) return
      event.preventDefault()
      event.stopPropagation()
      onSelect(option.id, option.source)
    }
  }

  function handlePanelKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
    if (!picker.query) return
    event.preventDefault()
    event.stopPropagation()
    picker.setQuery('')
    setActiveKey(null)
    inputRef.current?.focus()
  }

  function handleSetDefault(): void {
    void picker.setDefault().then((saved) => {
      if (saved) onClose()
    })
  }

  function renderOption(group: ModelPickerGroup, option: ModelPickerOption): JSX.Element {
    const disabled = group.reason !== null || option.reason !== null
    const active = !disabled && activeKey === option.key
    return (
      <div
        key={option.key}
        ref={(element) => {
          if (element) optionRefs.current.set(option.key, element)
          else optionRefs.current.delete(option.key)
        }}
        id={optionDomId(option.key)}
        role="option"
        tabIndex={-1}
        aria-selected={option.isSelected}
        aria-disabled={disabled ? true : undefined}
        className={cn(
          'flex w-full cursor-pointer items-start gap-2 px-3 py-1.5 text-left text-sm transition-colors',
          disabled
            ? 'cursor-not-allowed text-muted-foreground opacity-60'
            : 'text-foreground hover:bg-foreground/[0.06]',
          active && 'bg-foreground/[0.06]',
          option.isSelected && !disabled && 'bg-foreground/10 font-medium text-foreground',
        )}
        onClick={() => {
          if (!disabled) onSelect(option.id, option.source)
        }}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span {...contentLabel(option.label)} className="min-w-0 break-words">
              {option.label}
            </span>
            {option.isDefault && (
              <span className="shrink-0 rounded-sm bg-foreground/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                {t('Default model')}
              </span>
            )}
          </span>
          {option.reason && group.reason === null && (
            <span className="break-words text-xs text-muted-foreground">{option.reason}</span>
          )}
        </span>
        {option.isSelected && <Check aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />}
      </div>
    )
  }

  function renderGroup(group: ModelPickerGroup, groupIndex: number): JSX.Element {
    const groupLabelId = `${baseId}-group-${groupIndex}`
    const billing =
      group.billing === 'api'
        ? t('Billed by API usage')
        : group.billing === 'login'
          ? t('Uses login quota')
          : null
    return (
      <div
        key={group.source}
        role="group"
        aria-labelledby={groupLabelId}
        className={cn(groupIndex > 0 && 'mt-1 border-t border-border pt-1')}
      >
        <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              id={groupLabelId}
              {...contentLabel(group.label)}
              className="min-w-0 truncate text-xs font-medium text-muted-foreground"
            >
              {group.label}
            </span>
            {group.isDefaultEndpoint && (
              <span className="shrink-0 rounded-sm bg-foreground/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                {t('Default')}
              </span>
            )}
          </div>
          {billing && <span className="shrink-0 text-[10px] text-muted-foreground">{billing}</span>}
        </div>
        {group.reason && (
          <div className="flex items-start gap-2 px-3 pb-1 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 break-words">{group.reason}</span>
            {group.retryable && (
              <button
                type="button"
                onClick={picker.retry}
                className="shrink-0 font-medium text-foreground underline underline-offset-2"
              >
                {t('Check again')}
              </button>
            )}
          </div>
        )}
        {group.models.map((option) => renderOption(group, option))}
      </div>
    )
  }

  const ready = picker.status === 'ready'
  const hasGroups = picker.groups.length > 0
  const hasNotices = Boolean(picker.unavailableNotice || picker.defaultInvalidatedNotice || picker.saveError)

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handlePanelKeyDown}>
      {hasNotices && (
        <div className="flex shrink-0 flex-col gap-1.5 px-3 pt-2">
          {picker.unavailableNotice && (
            <p role="status" className="break-words text-xs text-destructive">
              {picker.unavailableNotice}
            </p>
          )}
          {picker.defaultInvalidatedNotice && (
            <p
              role="status"
              data-testid="model-default-invalidated"
              className="min-w-0 shrink-0 break-words rounded-md bg-foreground/[0.04] px-3 py-2 text-xs text-muted-foreground ring-1 ring-inset ring-border"
            >
              {picker.defaultInvalidatedNotice}
            </p>
          )}
          {picker.saveError && (
            <p role="alert" className="break-words text-xs text-destructive">
              {explainError(picker.saveError, t)}
            </p>
          )}
        </div>
      )}

      {ready && (
        <div className="shrink-0 px-2 pt-2">
          <div className={cn(controlFieldShell, 'h-8 px-2')}>
            <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-activedescendant={activeDomId}
              aria-label={t('Search models')}
              placeholder={t('Search models or sources')}
              value={picker.query}
              onChange={(event) => picker.setQuery(event.target.value)}
              onKeyDown={handleInputKeyDown}
              className={cn(controlFieldInner, 'h-8')}
            />
          </div>
        </div>
      )}

      <div
        id={listboxId}
        role={ready && hasGroups ? 'listbox' : undefined}
        aria-label={ready && hasGroups ? t('Models') : undefined}
        className="min-h-0 flex-1 overflow-y-auto py-1"
      >
        {!ready ? (
          picker.status === 'loading' ? (
            <p role="status" className="px-4 py-6 text-center text-sm text-muted-foreground">
              {t('Loading...')}
            </p>
          ) : (
            <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
              <p role="alert" className="break-words text-sm text-destructive">
                {picker.loadProblem || t('Failed to load models')}
              </p>
              <button
                type="button"
                onClick={picker.retry}
                className="text-xs font-medium text-foreground underline underline-offset-2"
              >
                {t('Retry')}
              </button>
            </div>
          )
        ) : !hasGroups ? (
          <div className="flex flex-col items-center gap-2 px-4 py-6 text-center text-sm text-muted-foreground">
            <p>{picker.query ? t('No models match your search.') : picker.emptyLabel()}</p>
            {picker.query && (
              <button
                type="button"
                onClick={() => picker.setQuery('')}
                className="text-xs font-medium text-foreground underline underline-offset-2"
              >
                {t('Clear search')}
              </button>
            )}
          </div>
        ) : (
          picker.groups.map((group, groupIndex) => renderGroup(group, groupIndex))
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1 border-t border-border p-1">
        {showSetDefault && picker.canSetDefault && (
          <button
            type="button"
            disabled={picker.saving}
            onClick={handleSetDefault}
            className="min-w-0 flex-1 rounded-md px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-foreground/[0.06] disabled:opacity-50"
          >
            {picker.saving
              ? t('Saving...')
              : t('Set as the default model for {{purpose}}', { purpose: picker.purposeLabel })}
          </button>
        )}
        <div className="ml-auto shrink-0 px-3 py-1">
          <ModelSetupLink label={t('Manage models')} onBeforeNavigate={onClose} className="text-xs" />
        </div>
      </div>
    </div>
  )
}
