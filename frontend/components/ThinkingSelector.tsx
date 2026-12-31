import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Brain, ChevronDown } from 'lucide-react'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'
import { composerToolButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { useModelCatalog } from '../contexts/ModelCatalogContext'
import { findModel } from '../lib/modelCatalog'

interface ThinkingSelectorProps {
  model: string
  provider: string
  value: string
  onChange: (thinking: string) => void
  disabled?: boolean
}

/** Catalog effort ids use readable names; other ids keep the label the catalog reports. */
const EFFORT_LABEL_KEYS: Record<string, string> = {
  none: 'Off',
  minimal: 'Very low',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Very high',
  max: 'Max',
}

/** Composer control that chooses the thinking effort of the current model. */
export function ThinkingSelector({
  model,
  provider,
  value,
  onChange,
  disabled = false,
}: ThinkingSelectorProps): JSX.Element {
  const { t } = useTranslation()
  const catalog = useModelCatalog()
  const entry = findModel(catalog.sources, provider, model)
  const options = entry?.thinking_options ?? []
  const selected = value ? options.find((option) => option.id === value) ?? null : null

  const effortLabel = (id: string, fallback: string): string => {
    const key = EFFORT_LABEL_KEYS[id]
    return key ? t(key) : fallback
  }

  const selectedLabel = selected ? effortLabel(selected.id, selected.label) : t('Default')
  const buttonLabel = t('Thinking: {{label}}', { label: selectedLabel })

  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const resetKey = `${provider}\n${model}\n${value}`
  const lastResetRef = useRef<string | null>(null)
  useEffect(() => {
    // A model missing from the catalog keeps its saved effort until the user picks another model.
    if (catalog.status !== 'ready' || !entry) return
    if (!value || selected) {
      lastResetRef.current = null
      return
    }
    if (lastResetRef.current === resetKey) return
    lastResetRef.current = resetKey
    onChangeRef.current('')
  }, [catalog.status, entry, resetKey, selected, value])

  const entries: MenuEntry[] = [
    {
      id: 'thinking:default',
      label: t('Default'),
      checked: selected === null,
      onSelect: () => onChange(''),
    },
    ...options.map((option) => ({
      id: `thinking:${option.id}`,
      label: effortLabel(option.id, option.label),
      checked: option.id === selected?.id,
      onSelect: () => onChange(option.id),
    })),
  ]

  const noOptions = options.length === 0

  return (
    <MenuButton
      label={buttonLabel}
      menuLabel={t('Thinking effort')}
      entries={entries}
      align="start"
      disabled={disabled || noOptions}
      hint={noOptions ? t('This model has no adjustable thinking effort.') : undefined}
      className={cn(composerToolButton, 'max-w-full')}
    >
      <span data-composer-wide="" className="min-w-0 truncate">{buttonLabel}</span>
      <span data-composer-narrow="" className="min-w-0 items-center gap-1">
        <Brain aria-hidden="true" />
        <span className="truncate">{selectedLabel}</span>
      </span>
      <ChevronDown aria-hidden="true" className="text-muted-foreground" />
    </MenuButton>
  )
}
