import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useOptionalModelDefaults } from '../contexts/ModelDefaultsContext'
import { retainedInvalidatedDefault } from '../lib/endpointState'
import type { ModelPurpose } from '../services/api'

interface UsePurposeModelSelectionOptions {
  fallbackModel?: string
  fallbackProvider?: string
  /** Every key change starts a fresh selection, including an empty document or a closed dialog. */
  resetKey?: string | number | boolean | null
}

export interface PurposeModelSelection {
  model: string
  provider: string
  select: (model: string, provider: string) => void
  selectAuto: (model: string, provider: string) => void
}

/** Why no purpose has a default model yet; null once the defaults are known or outside their provider. */
export function useMissingDefaults(): 'loading' | 'failed' | null {
  const context = useOptionalModelDefaults()
  if (context?.defaults !== null) return null
  return context.error ? 'failed' : 'loading'
}

/**
 * The local selection for one feature purpose. A saved default fills an untouched selection;
 * model picker changes are temporary until the user chooses "Set as default".
 */
export function usePurposeModelSelection(
  purpose: ModelPurpose,
  options: UsePurposeModelSelectionOptions = {},
): PurposeModelSelection {
  const { fallbackModel = '', fallbackProvider = '', resetKey } = options
  const defaults = useOptionalModelDefaults()?.defaults
  const resolved = defaults === null ? null : defaults?.[purpose]
  const entry = retainedInvalidatedDefault(resolved) ?? resolved
  const [choice, setChoice] = useState<{ model: string; provider: string } | null>(null)
  const resetRef = useRef(resetKey)
  const entryRef = useRef(entry)
  const choiceRef = useRef(choice)

  // Consumers use the callbacks as effect dependencies across default changes.
  useLayoutEffect(() => {
    entryRef.current = entry
  }, [entry])

  const select = useCallback((model: string, provider: string) => {
    // Consecutive selections can arrive before React commits the first one.
    const current = choiceRef.current
    if (!model && !current) return
    const saved = entryRef.current
    const sameModel = model === (current?.model ?? saved?.model)
    const previousProvider = current?.provider ?? saved?.endpoint_id ?? ''
    const next = model ? { model, provider: provider || (sameModel ? previousProvider : '') } : null
    choiceRef.current = next
    setChoice(next)
  }, [])

  const selectAuto = useCallback(
    (model: string, provider: string) => {
      const saved = entryRef.current
      if (saved === null) return
      const matchesDefault = saved?.model === model && saved.endpoint_id === provider
      select(matchesDefault ? '' : model, provider)
    },
    [select],
  )

  useLayoutEffect(() => {
    if (resetRef.current !== resetKey) select('', '')
    resetRef.current = resetKey
  }, [resetKey, select])

  if (choice) return { model: choice.model, provider: choice.provider || fallbackProvider, select, selectAuto }
  if (entry === null) return { model: '', provider: '', select, selectAuto }
  if (entry?.model) return { model: entry.model, provider: entry.endpoint_id || fallbackProvider, select, selectAuto }
  return { model: fallbackModel, provider: fallbackProvider, select, selectAuto }
}
