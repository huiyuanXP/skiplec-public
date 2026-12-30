import { useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { PAGE_VIEW_STATE_KEY, readView, writeView } from './useKnowledgePoints'

export const KNOWLEDGE_VIEW_STORAGE_KEY = 'knowledge-view'

function readStoredConditions(): string {
  try {
    return sessionStorage.getItem(KNOWLEDGE_VIEW_STORAGE_KEY) ?? ''
  } catch {
    // Storage can be unavailable (private mode); the address alone still carries the view.
    return ''
  }
}

function writeStoredConditions(conditions: string): void {
  try {
    sessionStorage.setItem(KNOWLEDGE_VIEW_STORAGE_KEY, conditions)
  } catch {
    // Storage can be unavailable (private mode, quota); the address alone still carries the view.
  }
}

function canonicalConditions(params: URLSearchParams): string {
  return writeView(new URLSearchParams(), readView(params)).toString()
}

/**
 * Remembers the filter conditions across visits to the knowledge page. A push navigation to the
 * bare address restores the remembered conditions in place; every other arrival follows the address.
 */
export function useRememberedView(): void {
  const location = useLocation()
  const navigate = useNavigate()
  const navigationType = useNavigationType()
  const skipWriteRef = useRef(false)

  useLayoutEffect(() => {
    if (navigationType !== 'PUSH') return
    const state = location.state as Record<string, unknown> | null
    if (state?.[PAGE_VIEW_STATE_KEY]) return
    if (new URLSearchParams(location.search).toString() !== '') return
    const stored = readStoredConditions()
    if (!stored) return
    const conditions = canonicalConditions(new URLSearchParams(stored))
    if (!conditions) return
    skipWriteRef.current = true
    navigate(
      { pathname: location.pathname, search: conditions, hash: location.hash },
      { replace: true, state: null },
    )
  }, [location.hash, location.pathname, location.search, location.state, navigate, navigationType])

  useLayoutEffect(() => {
    if (skipWriteRef.current) {
      skipWriteRef.current = false
      return
    }
    writeStoredConditions(canonicalConditions(new URLSearchParams(location.search)))
  }, [location.search])
}
