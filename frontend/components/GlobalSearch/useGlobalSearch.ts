import { useCallback, useState } from 'react'

export interface GlobalSearchState {
  open: boolean
  initialQuery: string
  openSearch: (query?: string) => void
  closeSearch: () => void
}

/** Shared open state for the global search dialog and its title-row trigger. */
export function useGlobalSearch(): GlobalSearchState {
  const [state, setState] = useState({ open: false, initialQuery: '' })
  const openSearch = useCallback((query = '') => {
    setState({ open: true, initialQuery: query })
  }, [])
  const closeSearch = useCallback(() => {
    setState((current) => ({ ...current, open: false }))
  }, [])
  return { open: state.open, initialQuery: state.initialQuery, openSearch, closeSearch }
}
