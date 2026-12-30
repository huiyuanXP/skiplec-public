import { useCallback, useRef, useState } from 'react'

/** A point row's identity and display term, enough for selection and batch feedback. */
export interface SelectableRow {
  id: string
  term: string
}

/** The selected points by id to term, kept across pages, sorting and filters. */
export function useSelection() {
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(() => new Map())
  const anchorRef = useRef<string | null>(null)

  const toggle = useCallback((row: SelectableRow, rows: readonly SelectableRow[], extend: boolean) => {
    // React may run the updater after the anchor has moved to this row.
    const anchor = anchorRef.current
    setSelected((previous) => {
      const next = new Map(previous)
      const select = !next.has(row.id)
      const from = anchor === null ? -1 : rows.findIndex((candidate) => candidate.id === anchor)
      const to = rows.findIndex((candidate) => candidate.id === row.id)
      if (extend && from >= 0 && to >= 0) {
        const [start, end] = from < to ? [from, to] : [to, from]
        for (let index = start; index <= end; index++) {
          const candidate = rows[index]
          if (select) next.set(candidate.id, candidate.term)
          else next.delete(candidate.id)
        }
      } else if (select) {
        next.set(row.id, row.term)
      } else {
        next.delete(row.id)
      }
      return next
    })
    anchorRef.current = row.id
  }, [])

  const togglePage = useCallback((rows: readonly SelectableRow[]) => {
    setSelected((previous) => {
      const next = new Map(previous)
      const all = rows.length > 0 && rows.every((row) => next.has(row.id))
      for (const row of rows) {
        if (all) next.delete(row.id)
        else next.set(row.id, row.term)
      }
      return next
    })
  }, [])

  const remove = useCallback((ids: readonly string[]) => {
    setSelected((previous) => {
      const next = new Map(previous)
      for (const id of ids) next.delete(id)
      return next
    })
  }, [])

  const addMany = useCallback((entries: Iterable<readonly [string, string]>) => {
    setSelected((previous) => {
      const next = new Map(previous)
      for (const [id, term] of entries) next.set(id, term)
      return next
    })
  }, [])

  const clear = useCallback(() => {
    anchorRef.current = null
    setSelected(new Map())
  }, [])

  return { selected, toggle, togglePage, remove, addMany, clear }
}
