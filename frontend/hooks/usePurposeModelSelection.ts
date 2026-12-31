import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useOptionalModelDefaults } from '../contexts/ModelDefaultsContext'
import { retainedInvalidatedDefault } from '../lib/endpointState'
import type { ModelPurpose } from '../services/api'

interface UsePurposeModelSelectionOptions {
  /** Every key change starts a fresh selection, including an empty document or a closed dialog. */
  resetKey?: string | number | boolean | null
}

export interface PurposeModelSelection {
  model: string
  provider: string
  thinking: string
  select: (model: string, provider: string, thinking?: string) => void
}

/** Why no purpose has a default model yet; null once the defaults are known or outside their provider. */
export function useMissingDefaults(): 'loading' | 'failed' | null {
  const context = useOptionalModelDefaults()
  if (context?.defaults !== null) return null
  return context.error ? 'failed' : 'loading'
}

/**
 * The local selection for one feature purpose. An untouched selection follows the server default,
 * including a saved default retained after its source became unavailable; model picker changes are
 * temporary until the user chooses "Set as default".
 */
export function usePurposeModelSelection(
  purpose: ModelPurpose,
  options: UsePurposeModelSelectionOptions = {},
): PurposeModelSelection {
  const { resetKey } = options
  const defaults = useOptionalModelDefaults()?.defaults
  const resolved = defaults === null || defaults === undefined ? null : defaults[purpose]
  const entry = resolved ? (retainedInvalidatedDefault(resolved) ?? resolved) : null
  const [choice, setChoice] = useState<{ model: string; provider: string; thinking: string } | null>(null)
  const resetRef = useRef(resetKey)
  const choiceRef = useRef(choice)

  const select = useCallback((model: string, provider: string, thinking = '') => {
    // Consecutive selections can arrive before React commits the first one.
    const current = choiceRef.current
    if (!model && !current) return
    const next = model ? { model, provider, thinking } : null
    choiceRef.current = next
    setChoice(next)
  }, [])

  useLayoutEffect(() => {
    if (resetRef.current !== resetKey) select('', '')
    resetRef.current = resetKey
  }, [resetKey, select])

  if (choice) return { ...choice, select }
  if (!entry?.model) return { model: '', provider: '', thinking: '', select }
  return {
    model: entry.model,
    provider: entry.endpoint_id,
    thinking: 'thinking' in entry ? entry.thinking ?? '' : '',
    select,
  }
}
