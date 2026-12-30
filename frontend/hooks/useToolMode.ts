import { useEffect, useState } from 'react'
import type { ReadingActionId } from '../lib/actions/types'

const EDITABLE_SELECTOR = 'input, textarea, select'

export function useToolMode(
  defaultTool: ReadingActionId = 'select',
  resetKey?: unknown,
  availableTools?: readonly ReadingActionId[],
) {
  const [activeTool, setActiveTool] = useState<ReadingActionId>(defaultTool)
  const availableKey = availableTools?.join(',')
  const unavailable = availableKey !== undefined && !availableKey.split(',').includes(activeTool)
  const effectiveTool: ReadingActionId = unavailable ? 'select' : activeTool

  useEffect(() => {
    setActiveTool(defaultTool)
  }, [defaultTool, resetKey])

  useEffect(() => {
    if (unavailable) setActiveTool('select')
  }, [unavailable])

  useEffect(() => {
    if (effectiveTool === 'select') return
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.closest(EDITABLE_SELECTOR)) return
      if (document.querySelector('[role="dialog"]')) return
      setActiveTool('select')
    }
    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [effectiveTool])

  return { activeTool: effectiveTool, setActiveTool }
}
