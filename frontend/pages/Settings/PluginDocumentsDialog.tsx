import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ChevronDown, Search, Trash2 } from 'lucide-react'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { OverflowMenu } from '@/components/ui/OverflowMenu'
import { TrashDialog } from '@/components/TrashDialog'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { MenuButton, useContextMenu, type MenuEntry } from '@/components/ui/Menu'
import { Tooltip } from '@/components/ui/Tooltip'
import {
  controlButton,
  controlFieldInner,
  controlFieldShell,
  controlIconButton,
  controlQuietButton,
  rowList,
} from '@/components/ui/controls'
import { useTrashUndo } from '@/hooks/useTrashUndo'
import { contentLabel } from '@/lib/contentLabel'
import { captureError } from '@/lib/errors'
import { downloadTextFile } from '@/lib/imageActions'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { apiService } from '@/services/api'
import type { PluginDocumentContent, PluginDocumentSummary } from '@/services/api/pluginsApi'
import { noteLabel } from '@/components/sidebarNotes'
import { noteViewFromItem } from '../HtmlNotes/noteView'
import { deletePluginDocuments, exportPluginDocuments, type PluginDocumentDeleteResult } from './pluginDocuments'

const PAGE_SIZE = 50
const SEARCH_DEBOUNCE_MS = 250

interface PluginDocumentsDialogProps {
  pluginId: string
  title: string
  onClose: () => void
  onChanged: () => void
}

interface PendingFocus {
  rowId: string | null
  scrollTop: number
}

function mergeDocuments(
  current: readonly PluginDocumentSummary[],
  incoming: readonly PluginDocumentSummary[],
): PluginDocumentSummary[] {
  const byId = new Map(current.map((document) => [document.id, document]))
  for (const document of incoming) {
    if (!byId.has(document.id)) byId.set(document.id, document)
  }
  return [...byId.values()]
}

export function PluginDocumentsDialog({
  pluginId,
  title,
  onClose,
  onChanged,
}: PluginDocumentsDialogProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const [documents, setDocuments] = useState<PluginDocumentSummary[]>([])
  const [total, setTotal] = useState(0)
  const [listLoading, setListLoading] = useState(true)
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [listError, setListError] = useState<{ cause: unknown } | null>(null)
  const [actionError, setActionError] = useState('')
  const [queryText, setQueryText] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [selectionActive, setSelectionActive] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [view, setView] = useState<'list' | 'read'>('list')
  const [readDoc, setReadDoc] = useState<PluginDocumentSummary | null>(null)
  const [readContent, setReadContent] = useState<PluginDocumentContent | null>(null)
  const [readLoading, setReadLoading] = useState(false)
  const [readError, setReadError] = useState<{ cause: unknown } | null>(null)
  const [readAttempt, setReadAttempt] = useState(0)
  const [deleting, setDeleting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const [noteNames, setNoteNames] = useState<Map<string, string> | null>(null)
  const [pendingFocus, setPendingFocus] = useState<PendingFocus | null>(null)

  const generationRef = useRef(0)
  const nextOffsetRef = useRef(0)
  const queryRef = useRef('')
  const debounceRef = useRef<number | null>(null)
  const composingRef = useRef(false)
  const savedScrollRef = useRef(0)
  const listScrollRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const backButtonRef = useRef<HTMLButtonElement>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  const contextMenu = useContextMenu()
  const busy = deleting || exporting

  const loadFirstPage = useCallback(
    async (query: string) => {
      const generation = ++generationRef.current
      setListLoading(true)
      setListError(null)
      setActionError('')
      setLoadingMore(false)
      nextOffsetRef.current = 0
      try {
        const page = await apiService.listPluginDocuments({
          plugin_id: pluginId,
          query: query || undefined,
          limit: PAGE_SIZE,
          offset: 0,
        })
        if (generation !== generationRef.current) return
        setDocuments(mergeDocuments([], page.documents))
        setTotal(page.total)
        nextOffsetRef.current = page.documents.length
      } catch (cause) {
        if (generation !== generationRef.current) return
        captureError(cause, 'plugin-document-list')
        setListError({ cause })
      } finally {
        if (generation === generationRef.current) {
          setListLoading(false)
          setLoadedOnce(true)
        }
      }
    },
    [pluginId],
  )

  useEffect(() => {
    void loadFirstPage(searchQuery)
  }, [loadFirstPage, searchQuery])

  useEffect(() => {
    queryRef.current = searchQuery
  }, [searchQuery])

  useEffect(
    () => () => {
      generationRef.current += 1
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current)
    },
    [],
  )

  useEffect(() => {
    let cancelled = false
    apiService
      .listHtmlNotes()
      .then((items) => {
        if (cancelled) return
        const names = new Map<string, string>()
        for (const item of items) names.set(item.task_id, noteLabel(noteViewFromItem(item)))
        setNoteNames(names)
      })
      .catch((cause: unknown) => {
        if (!cancelled) captureError(cause, 'plugin-document-notes')
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (view !== 'read' || !readDoc) return
    let cancelled = false
    setReadLoading(true)
    setReadError(null)
    apiService
      .getPluginDocument(readDoc.id)
      .then((content) => {
        if (!cancelled) setReadContent(content)
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        captureError(cause, 'plugin-document-get')
        setReadError({ cause })
      })
      .finally(() => {
        if (!cancelled) setReadLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [view, readDoc, readAttempt])

  useEffect(() => {
    if (view === 'read') backButtonRef.current?.focus({ preventScroll: true })
  }, [view, readDoc])

  useLayoutEffect(() => {
    if (view !== 'list' || !pendingFocus) return
    const scroller = listScrollRef.current
    if (pendingFocus.rowId) {
      const row = rowRefs.current.get(pendingFocus.rowId)
      if (row) {
        if (scroller) scroller.scrollTop = pendingFocus.scrollTop
        setPendingFocus(null)
        row.focus({ preventScroll: true })
      } else if (!listLoading) {
        setPendingFocus(null)
      }
      return
    }
    const search = searchInputRef.current
    if (search) {
      if (scroller) scroller.scrollTop = pendingFocus.scrollTop
      setPendingFocus(null)
      search.focus({ preventScroll: true })
    } else if (!listLoading) {
      setPendingFocus(null)
    }
  }, [view, documents, listLoading, pendingFocus])

  const reload = useCallback(() => loadFirstPage(queryRef.current), [loadFirstPage])

  const showUndo = useTrashUndo(async () => {
    await reload()
    onChanged()
  })

  const scheduleSearch = useCallback((value: string) => {
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current)
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null
      setSearchQuery(value.trim())
    }, SEARCH_DEBOUNCE_MS)
  }, [])

  const cancelSearchTimer = () => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }

  const clearSearch = () => {
    cancelSearchTimer()
    searchInputRef.current?.focus()
    setQueryText('')
    setSearchQuery('')
    // Keeps the search field mounted while the unfiltered first page loads, so focus stays in it.
    setListLoading(true)
  }

  const loadMore = async () => {
    if (loadingMore || listLoading) return
    const generation = generationRef.current
    setLoadingMore(true)
    try {
      const page = await apiService.listPluginDocuments({
        plugin_id: pluginId,
        query: searchQuery || undefined,
        limit: PAGE_SIZE,
        offset: nextOffsetRef.current,
      })
      if (generation !== generationRef.current) return
      nextOffsetRef.current += page.documents.length
      setDocuments((current) => mergeDocuments(current, page.documents))
      setTotal(page.total)
    } catch (cause) {
      if (generation !== generationRef.current) return
      captureError(cause, 'plugin-document-list')
      setActionError(explainFailure('Failed to load content', cause, t))
    } finally {
      if (generation === generationRef.current) setLoadingMore(false)
    }
  }

  const metaLine = (document: PluginDocumentSummary): string => {
    const updated = t('Updated {{time}}', {
      time: new Date(document.updated_at).toLocaleDateString(i18n?.language),
    })
    const link = document.links.find((entry) => entry.startsWith('note:'))
    const note = link && noteNames ? noteNames.get(link.slice('note:'.length)) : undefined
    return note ? `${t('From {{title}}', { title: note })} · ${updated}` : updated
  }

  const openRead = (document: PluginDocumentSummary) => {
    savedScrollRef.current = listScrollRef.current?.scrollTop ?? 0
    setActionError('')
    setReadContent(null)
    setReadError(null)
    setReadDoc(document)
    setView('read')
  }

  const backToList = () => {
    const rowId = readDoc?.id ?? null
    setActionError('')
    setReadError(null)
    setReadContent(null)
    setReadDoc(null)
    setView('list')
    setPendingFocus({ rowId, scrollTop: savedScrollRef.current })
  }

  const exportDocument = async (document: PluginDocumentSummary, format: 'markdown' | 'json') => {
    if (busy) return
    setExporting(true)
    setActionError('')
    try {
      const exported = await apiService.exportPluginDocument(document.id, format)
      downloadTextFile(exported.content, exported.file_name, exported.media_type)
    } catch (cause) {
      captureError(cause, 'plugin-document-export')
      setActionError(explainFailure('Failed to export content', cause, t))
    } finally {
      setExporting(false)
    }
  }

  const exportSelection = async () => {
    const targets = documents.filter((document) => selectedIds.has(document.id))
    if (busy || targets.length === 0) return
    setExporting(true)
    setActionError('')
    try {
      await exportPluginDocuments(targets, title)
    } catch (cause) {
      captureError(cause, 'plugin-document-export')
      setActionError(explainFailure('Failed to export content', cause, t))
    } finally {
      setExporting(false)
    }
  }

  const deleteDocuments = async (targets: readonly PluginDocumentSummary[]) => {
    if (deleting || targets.length === 0) return
    setDeleting(true)
    setActionError('')
    let result: PluginDocumentDeleteResult
    try {
      result = await deletePluginDocuments(targets.map((document) => document.id))
    } catch (cause) {
      setDeleting(false)
      captureError(cause, 'plugin-document-delete')
      setActionError(t('Nothing was deleted: {{reason}}', { reason: explainError(cause, t) }))
      return
    }
    setDeleting(false)
    const deletedIds = new Set(result.deleted)
    if (result.deleted.length > 0) {
      setDocuments((current) => current.filter((document) => !deletedIds.has(document.id)))
      setTotal((current) => Math.max(0, current - result.deleted.length))
      nextOffsetRef.current = Math.max(0, nextOffsetRef.current - result.deleted.length)
      setSelectedIds((current) => new Set([...current].filter((id) => !deletedIds.has(id))))
      if (readDoc && deletedIds.has(readDoc.id)) {
        setReadContent(null)
        setReadError(null)
        setReadDoc(null)
        setView('list')
        setPendingFocus({ rowId: null, scrollTop: 0 })
      }
      const allLoadedGone = documents.every((document) => deletedIds.has(document.id))
      if (allLoadedGone && total > result.deleted.length) void reload()
      onChanged()
      const message =
        targets.length === 1
          ? targets[0].title
          : t('{{count}} documents moved to Trash', { count: result.deleted.length })
      showUndo('plugin_document', result.deleted, message)
    }
    if (result.failed.length > 0) {
      const reason = explainError(result.firstFailure, t)
      setActionError(
        result.deleted.length > 0
          ? t('Deleted {{deleted}}; {{failed}} not deleted: {{reason}}', {
              deleted: result.deleted.length,
              failed: result.failed.length,
              reason,
            })
          : t('Nothing was deleted: {{reason}}', { reason }),
      )
    }
  }

  const deleteFromList = (targets: readonly PluginDocumentSummary[]) => {
    if (deleting || targets.length === 0) return
    setPendingFocus({ rowId: null, scrollTop: listScrollRef.current?.scrollTop ?? 0 })
    void deleteDocuments(targets)
  }

  const deleteSelection = () => {
    const targets = documents.filter((document) => selectedIds.has(document.id))
    if (deleting || targets.length === 0) return
    setSelectionActive(false)
    setSelectedIds(new Set())
    deleteFromList(targets)
  }

  const exitSelection = () => {
    setSelectionActive(false)
    setSelectedIds(new Set())
    setPendingFocus({ rowId: null, scrollTop: listScrollRef.current?.scrollTop ?? 0 })
  }

  const enterSelection = (document: PluginDocumentSummary) => {
    setSelectionActive(true)
    setSelectedIds((current) => new Set(current).add(document.id))
  }

  const toggleSelected = (id: string, checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const rowMenu = (document: PluginDocumentSummary): MenuEntry[] => [
    { id: 'open', label: t('Open'), disabled: deleting, onSelect: () => openRead(document) },
    {
      id: 'export-markdown',
      label: t('Export Markdown'),
      disabled: busy,
      onSelect: () => void exportDocument(document, 'markdown'),
    },
    {
      id: 'export-json',
      label: t('Export JSON'),
      disabled: busy,
      onSelect: () => void exportDocument(document, 'json'),
    },
    { id: 'select', label: t('Select multiple'), disabled: deleting, onSelect: () => enterSelection(document) },
    { id: 'delete', label: t('Delete'), danger: true, disabled: busy, onSelect: () => deleteFromList([document]) },
  ]

  const readExportEntries = (document: PluginDocumentSummary): MenuEntry[] => [
    {
      id: 'export-markdown',
      label: t('Export Markdown'),
      disabled: busy,
      onSelect: () => void exportDocument(document, 'markdown'),
    },
    {
      id: 'export-json',
      label: t('Export JSON'),
      disabled: busy,
      onSelect: () => void exportDocument(document, 'json'),
    },
  ]

  const listErrorMessage = listError ? explainFailure('Failed to load content', listError.cause, t) : ''
  const readErrorMessage = readError ? explainFailure('Failed to load content', readError.cause, t) : ''
  const selectedVisible = documents.filter((document) => selectedIds.has(document.id))
  const showToolbar =
    documents.length > 0 || queryText.trim() !== '' || searchQuery !== '' || (listLoading && loadedOnce)

  const readBody = readDoc ? (
    <div>
      {actionError && (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {actionError}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{metaLine(readDoc)}</p>
      {readLoading ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          {t('Loading...')}
        </p>
      ) : readError ? (
        <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 text-sm text-destructive">
          <p>{readErrorMessage}</p>
          <button type="button" className={controlButton} onClick={() => setReadAttempt((value) => value + 1)}>
            {t('Retry')}
          </button>
        </div>
      ) : readContent ? (
        <MarkdownRenderer content={readContent.markdown} baseImagePath="" className="mt-3" />
      ) : null}
    </div>
  ) : null

  const listBody = (
    <div className="flex h-full min-h-0 flex-col">
      {showToolbar && (
        <div className={cn(controlFieldShell, 'mb-2 h-8 w-full shrink-0 px-2')}>
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            inputMode="search"
            className={controlFieldInner}
            aria-label={t('Search by title')}
            placeholder={t('Search by title')}
            autoComplete="off"
            spellCheck={false}
            value={queryText}
            onChange={(event) => {
              const value = event.target.value
              setQueryText(value)
              if (composingRef.current || (event.nativeEvent as InputEvent).isComposing) return
              scheduleSearch(value)
            }}
            onCompositionStart={() => {
              composingRef.current = true
              cancelSearchTimer()
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false
              const value = event.currentTarget.value
              setQueryText(value)
              scheduleSearch(value)
            }}
          />
        </div>
      )}
      {actionError && (
        <p role="alert" className="mb-2 shrink-0 text-sm text-destructive">
          {actionError}
        </p>
      )}
      <div ref={listScrollRef} className="min-h-0 flex-1 overflow-y-auto">
        {listLoading ? (
          <p role="status" className="py-10 text-center text-sm text-muted-foreground">
            {t('Loading...')}
          </p>
        ) : listError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 py-4 text-sm text-destructive">
            <p>{listErrorMessage}</p>
            <button type="button" className={controlButton} onClick={() => void loadFirstPage(searchQuery)}>
              {t('Retry')}
            </button>
          </div>
        ) : documents.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-10 text-center text-sm text-muted-foreground">
            <p>{searchQuery ? t('No content matches your search') : t('No content here')}</p>
            {searchQuery && (
              <button type="button" className={controlButton} onClick={clearSearch}>
                {t('Clear search')}
              </button>
            )}
          </div>
        ) : (
          <>
            <ul className={rowList}>
              {documents.map((document) => (
                <li
                  key={document.id}
                  className="flex items-center gap-2 py-2.5"
                  onContextMenu={(event) =>
                    contextMenu.open(event, { label: t('Content actions'), entries: rowMenu(document) })
                  }
                  onKeyDown={(event) => {
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                      contextMenu.open(event, { label: t('Content actions'), entries: rowMenu(document) })
                    }
                  }}
                >
                  {selectionActive && (
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 cursor-pointer accent-foreground"
                      aria-label={t('Select: {{title}}', { title: document.title })}
                      checked={selectedIds.has(document.id)}
                      onChange={(event) => toggleSelected(document.id, event.target.checked)}
                    />
                  )}
                  <button
                    ref={(element) => {
                      if (element) rowRefs.current.set(document.id, element)
                      else rowRefs.current.delete(document.id)
                    }}
                    type="button"
                    className="group flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                    onClick={() => openRead(document)}
                  >
                    <span
                      {...contentLabel(document.title)}
                      className="text-sm font-medium text-foreground [overflow-wrap:anywhere] group-hover:underline"
                    >
                      {document.title}
                    </span>
                    <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {metaLine(document)}
                    </span>
                  </button>
                  <OverflowMenu
                    items={rowMenu(document)}
                    label={t('More actions for {{title}}', { title: document.title })}
                    menuLabel={t('Content actions')}
                  />
                </li>
              ))}
            </ul>
            {nextOffsetRef.current < total && (
              <div className="flex justify-center py-3">
                <button type="button" className={controlButton} disabled={loadingMore} onClick={() => void loadMore()}>
                  {t('Load more')}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )

  const listFooter = (
    <div className="flex w-full min-w-0 items-center justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {selectionActive && (
          <>
            <span className="whitespace-nowrap text-sm text-foreground/85">
              {t('{{count}} documents selected', { count: selectedVisible.length })}
            </span>
            <button
              type="button"
              className={controlButton}
              disabled={busy || selectedVisible.length === 0}
              onClick={() => void exportSelection()}
            >
              {t('Export')}
            </button>
            <button
              type="button"
              className={cn(controlQuietButton, 'text-destructive hover:text-destructive')}
              disabled={busy || selectedVisible.length === 0}
              onClick={deleteSelection}
            >
              {t('Delete')}
            </button>
            <button type="button" className={controlButton} disabled={deleting} onClick={exitSelection}>
              {t('Done')}
            </button>
          </>
        )}
      </div>
      <Tooltip>
        <button
          type="button"
          className={controlIconButton}
          aria-label={t('Trash')}
          disabled={deleting}
          onClick={() => setTrashOpen(true)}
        >
          <Trash2 aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  )

  const readActions = readDoc ? (
    <>
      <MenuButton
        label={t('Export')}
        menuLabel={t('Export')}
        entries={readExportEntries(readDoc)}
        className={controlButton}
        disabled={busy}
      >
        {t('Export')}
        <ChevronDown aria-hidden="true" />
      </MenuButton>
      <button
        type="button"
        className={cn(controlButton, 'text-destructive hover:text-destructive')}
        disabled={busy}
        onClick={() => void deleteDocuments([readDoc])}
      >
        {t('Delete')}
      </button>
    </>
  ) : undefined

  return (
    <>
      <ModalFrame
        title={view === 'read' && readDoc ? readDoc.title : t('{{name}} contents', { name: title })}
        onClose={onClose}
        busy={deleting}
        leading={
          view === 'read' ? (
            <Tooltip>
              <button
                ref={backButtonRef}
                type="button"
                className={controlIconButton}
                aria-label={t('Back to content list')}
                onClick={backToList}
              >
                <ArrowLeft aria-hidden="true" />
              </button>
            </Tooltip>
          ) : undefined
        }
        actions={view === 'read' ? readActions : undefined}
        className="h-[min(720px,100%)] max-w-3xl max-sm:mx-0 max-sm:h-full max-sm:max-h-full max-sm:max-w-none max-sm:w-screen max-sm:rounded-none max-sm:p-4"
        footer={view === 'list' ? listFooter : undefined}
      >
        {view === 'read' ? readBody : listBody}
      </ModalFrame>
      {contextMenu.element}
      {trashOpen && (
        <TrashDialog
          onClose={() => setTrashOpen(false)}
          onRestored={async () => {
            await reload()
            onChanged()
          }}
        />
      )}
    </>
  )
}
