import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Layers, Loader2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { noteDetails, noteLabel } from '../sidebarNotes'
import { composerToolButton, controlButton, focusRing } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { useFloatingPanel } from '@/hooks/useFloatingPanel'
import { apiService } from '../../services/api'
import type { ChatSourceScope, Course, HtmlNoteItem } from '../../services/api'
import { captureError } from '../../lib/errors'
import { explainFailure } from '../../lib/providerErrors'
import { MAX_SCOPE_COURSES, MAX_SCOPE_NOTES } from '../../services/api/chatLimits'
import { contentLabel } from '@/lib/contentLabel'

interface ChatScopeSelectorProps {
  readonly scope: ChatSourceScope
  readonly onChange: (next: ChatSourceScope, options?: { pruned?: boolean }) => void
  readonly disabled?: boolean
}

interface Catalog {
  courses: Course[]
  notes: HtmlNoteItem[]
}

type ScopeKind = 'note_ids' | 'course_ids'

function scopeSignature(noteIds: readonly string[], courseIds: readonly string[]): string {
  return JSON.stringify([courseIds, noteIds])
}

interface SelectedItem {
  kind: ScopeKind
  id: string
  label: string
}

export function ChatScopeSelector({ scope, onChange, disabled = false }: ChatScopeSelectorProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const [isOpen, setIsOpen] = useState(false)
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [loadingCatalog, setLoadingCatalog] = useState(false)
  const [catalogError, setCatalogError] = useState<{ cause: unknown } | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const requestIdRef = useRef(0)
  const unavailableAttemptRef = useRef<string | null>(null)
  const unavailableFilteredRef = useRef<string | null>(null)
  const recheckedScopeRef = useRef<string | null>(null)
  const lastScopeRef = useRef(scope)
  const [unavailableCount, setUnavailableCount] = useState(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestIdRef.current += 1
    }
  }, [])

  const loadCatalog = useCallback(async () => {
    const request = ++requestIdRef.current
    setLoadingCatalog(true)
    setCatalogError(null)
    try {
      const [courses, notes] = await Promise.all([apiService.listCourses(), apiService.listHtmlNotes()])
      if (!mountedRef.current || request !== requestIdRef.current) return
      setCatalog({ courses, notes })
    } catch (error) {
      if (!mountedRef.current || request !== requestIdRef.current) return
      captureError(error, 'chat-source-catalog')
      setCatalogError({ cause: error })
    } finally {
      if (mountedRef.current && request === requestIdRef.current) setLoadingCatalog(false)
    }
  }, [])

  const hasSelection = scope.note_ids.length > 0 || scope.course_ids.length > 0

  // A restored conversation shows its selected names, so the catalog loads for its ids.
  useEffect(() => {
    if (hasSelection && !catalog && !loadingCatalog && !catalogError) void loadCatalog()
  }, [hasSelection, catalog, loadingCatalog, catalogError, loadCatalog])

  const close = useCallback((restoreFocus = false) => {
    setIsOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  useFloatingPanel({ triggerRef, panelRef, isOpen, openUpward: true, align: 'start' })

  useEffect(() => {
    if (!isOpen) return
    function handleClickOutside(event: MouseEvent): void {
      const target = event.target as Node
      if (containerRef.current?.contains(target) || panelRef.current?.contains(target)) return
      close()
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.stopPropagation()
        close(true)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [close, isOpen])

  const courseLabels = useMemo(
    () => new Map((catalog?.courses ?? []).map((course) => [course.id, course.name || course.id])),
    [catalog],
  )
  const { noteLabels, details } = useMemo(() => {
    const notes = (catalog?.notes ?? []).map((note) => ({
      id: note.task_id,
      title: note.display_name || note.file_name || note.task_id,
      heading: note.heading,
      createdAt: new Date((note.created_at ?? note.mtime) * 1000),
    }))
    return {
      noteLabels: new Map(notes.map((note) => [note.id, noteLabel(note)])),
      details: noteDetails(notes, i18n?.language),
    }
  }, [catalog, i18n?.language])

  // A restored conversation can name notes or courses that were deleted or are in the trash;
  // keep only catalog entries, clear them from the selection and announce how many disappeared.
  const availableScope: ChatSourceScope = useMemo(() => {
    if (!catalog) return scope
    const courseIds = new Set(catalog.courses.map((course) => course.id))
    const noteIds = new Set(catalog.notes.map((note) => note.task_id))
    return {
      note_ids: scope.note_ids.filter((id) => noteIds.has(id)),
      course_ids: scope.course_ids.filter((id) => courseIds.has(id)),
    }
  }, [catalog, scope])

  useEffect(() => {
    if (!catalog) return
    const scopeChanged = lastScopeRef.current !== scope
    lastScopeRef.current = scope
    const currentSignature = scopeSignature(scope.note_ids, scope.course_ids)
    const missing =
      scope.note_ids.length -
      availableScope.note_ids.length +
      (scope.course_ids.length - availableScope.course_ids.length)
    if (missing === 0) {
      recheckedScopeRef.current = null
      const hadPending = unavailableAttemptRef.current !== null
      if (hadPending && currentSignature !== unavailableAttemptRef.current) {
        unavailableAttemptRef.current = null
      }
      if (
        !hadPending &&
        unavailableFilteredRef.current !== null &&
        (scopeChanged || currentSignature !== unavailableFilteredRef.current)
      ) {
        unavailableFilteredRef.current = null
        setUnavailableCount(0)
      }
      return
    }
    if (recheckedScopeRef.current !== currentSignature) {
      recheckedScopeRef.current = currentSignature
      void loadCatalog()
      return
    }
    if (unavailableAttemptRef.current === currentSignature) return
    unavailableAttemptRef.current = currentSignature
    unavailableFilteredRef.current = scopeSignature(availableScope.note_ids, availableScope.course_ids)
    setUnavailableCount(missing)
    onChange(availableScope, { pruned: true })
  }, [availableScope, catalog, loadCatalog, onChange, scope])

  const selected: SelectedItem[] = useMemo(
    () => [
      ...availableScope.course_ids.map((id) => ({
        kind: 'course_ids' as const,
        id,
        label: courseLabels.get(id) ?? id,
      })),
      ...availableScope.note_ids.map((id) => ({ kind: 'note_ids' as const, id, label: noteLabels.get(id) ?? id })),
    ],
    [availableScope.course_ids, availableScope.note_ids, courseLabels, noteLabels],
  )

  function maxFor(kind: ScopeKind): number {
    return kind === 'note_ids' ? MAX_SCOPE_NOTES : MAX_SCOPE_COURSES
  }

  function toggle(kind: ScopeKind, id: string): void {
    if (disabled) return
    const current = availableScope[kind]
    if (!current.includes(id) && current.length >= maxFor(kind)) return
    const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    onChange({
      note_ids: kind === 'note_ids' ? next : availableScope.note_ids,
      course_ids: kind === 'course_ids' ? next : availableScope.course_ids,
    })
  }

  function renderOption(kind: ScopeKind, id: string, label: string, detail?: string): JSX.Element {
    const checked = availableScope[kind].includes(id)
    const optionDisabled = disabled || (!checked && availableScope[kind].length >= maxFor(kind))
    return (
      <label
        key={`${kind}-${id}`}
        className={cn(
          'flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-foreground transition-colors',
          optionDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-foreground/[0.06]',
        )}
      >
        <input
          type="checkbox"
          checked={checked}
          disabled={optionDisabled}
          className={cn('size-4 shrink-0 accent-foreground disabled:cursor-not-allowed', focusRing)}
          onChange={() => toggle(kind, id)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              toggle(kind, id)
            }
          }}
        />
        <span className="min-w-0 flex-1">
          <span {...contentLabel(label)} className="block truncate">
            {label}
          </span>
          {detail && (
            <span {...contentLabel(detail)} className="block truncate text-[11px] text-muted-foreground">
              {detail}
            </span>
          )}
        </span>
      </label>
    )
  }

  const selectedNames = selected.map((item) => item.label).join(', ')
  const triggerAccessibleName = selected.length
    ? t('Sources: {{names}}', { names: selectedNames })
    : t('Sources')
  const triggerText = selected.length ? t('Sources {{count}}', { count: selected.length }) : t('Sources')

  return (
    <div ref={containerRef} className="relative min-w-0">
      <Tooltip>
        <button
          ref={triggerRef}
          type="button"
          className={cn(composerToolButton, 'max-w-full')}
          aria-label={triggerAccessibleName}
          aria-expanded={isOpen}
          aria-haspopup="dialog"
          disabled={disabled}
          onClick={() => {
            if (isOpen) {
              close()
              return
            }
            setIsOpen(true)
            if (!catalog && !loadingCatalog && !catalogError) void loadCatalog()
          }}
        >
          <Layers aria-hidden="true" />
          <span data-composer-wide="" className="whitespace-nowrap">{triggerText}</span>
          {selected.length > 0 && (
            <span data-composer-narrow="" className="tabular-nums">
              {selected.length}
            </span>
          )}
          <ChevronDown data-composer-wide="" className="text-muted-foreground" aria-hidden="true" />
        </button>
      </Tooltip>

      {isOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={t('Chat sources')}
            className="fixed z-[55] flex max-h-[min(28rem,calc(100dvh_-_1rem))] w-72 max-w-[min(20rem,calc(100vw_-_1rem))] flex-col overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-lg ring-1 ring-border"
          >
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {selected.length > 0 && (
                <div className="mb-2 border-b border-border pb-2">
                  <div className="flex items-center justify-between px-1 pb-1 text-[11px] font-medium text-muted-foreground">
                    <span>{t('Selected sources')}</span>
                    <span>{selected.length}</span>
                  </div>
                  <ul
                    role="list"
                    aria-label={t('Selected sources')}
                    className="flex min-w-0 flex-wrap items-center gap-1.5"
                    data-testid="selected-sources"
                  >
                    {selected.map((item) => (
                      <li
                        key={`${item.kind}-${item.id}`}
                        data-testid="selected-source"
                        className="inline-flex max-w-full items-center gap-1 rounded-md bg-foreground/[0.08] py-0.5 pl-2 pr-1 text-xs text-foreground"
                      >
                        <span {...contentLabel(item.label)} className="truncate">
                          {item.label}
                        </span>
                        <Tooltip>
                          <button
                            type="button"
                            onClick={() => toggle(item.kind, item.id)}
                            disabled={disabled}
                            aria-label={`${t('Remove')} ${item.label}`}
                            className={cn(
                              'rounded-md p-0.5 text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50',
                              focusRing,
                            )}
                          >
                            <X className="size-3" aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {unavailableCount > 0 && (
                <p
                  role="status"
                  data-testid="unavailable-sources"
                  className="mb-2 px-1 text-xs text-muted-foreground"
                >
                  {t('{{count}} sources are no longer available', { count: unavailableCount })}
                </p>
              )}

              <section aria-label={t('Chat sources')} className="space-y-3">
                {loadingCatalog ? (
                  <div className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    {t('Loading...')}
                  </div>
                ) : catalogError ? (
                  <div role="alert" className="space-y-2 px-2 py-3 text-sm text-muted-foreground">
                    <p>{explainFailure('Could not load sources.', catalogError.cause, t)}</p>
                    <button type="button" className={controlButton} onClick={() => void loadCatalog()}>
                      {t('Retry')}
                    </button>
                  </div>
                ) : catalog ? (
                  <>
                    <div>
                      <div className="flex items-center justify-between px-1 pb-1 text-[11px] font-medium text-muted-foreground">
                        <span>{t('Courses')}</span>
                        <span data-testid="course-allowance">
                          {`${Math.max(0, MAX_SCOPE_COURSES - availableScope.course_ids.length)}/${MAX_SCOPE_COURSES} ${t('remaining')}`}
                        </span>
                      </div>
                      {catalog.courses.length === 0 ? (
                        <div className="px-2 py-1 text-sm text-muted-foreground">{t('No courses')}</div>
                      ) : (
                        <div className="space-y-0.5">
                          {catalog.courses.map((course) =>
                            renderOption('course_ids', course.id, course.name || course.id),
                          )}
                        </div>
                      )}
                    </div>
                    <div>
                      <div className="flex items-center justify-between px-1 pb-1 text-[11px] font-medium text-muted-foreground">
                        <span>{t('Notes')}</span>
                        <span data-testid="note-allowance">
                          {`${Math.max(0, MAX_SCOPE_NOTES - availableScope.note_ids.length)}/${MAX_SCOPE_NOTES} ${t('remaining')}`}
                        </span>
                      </div>
                      {catalog.notes.length === 0 ? (
                        <div className="px-2 py-1 text-sm text-muted-foreground">{t('No notes')}</div>
                      ) : (
                        <div className="space-y-0.5">
                          {catalog.notes.map((note) =>
                            renderOption(
                              'note_ids',
                              note.task_id,
                              noteLabels.get(note.task_id) ?? note.task_id,
                              [details.get(note.task_id), note.course_id && courseLabels.get(note.course_id)]
                                .filter(Boolean)
                                .join(' · '),
                            ),
                          )}
                        </div>
                      )}
                    </div>
                  </>
                ) : null}
              </section>
            </div>

            <div className="flex justify-end border-t border-border p-2">
              <button type="button" className={controlButton} onClick={() => close(true)} disabled={disabled}>
                {t('Done')}
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
