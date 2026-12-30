import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { TiptapEditorHTMLElement } from '@tiptap/core'
import { useTranslation } from 'react-i18next'
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import type { TiptapEditorRef } from '../TiptapEditor'
import { controlBandButton, controlButton, controlField } from '../ui/controls'
import { findMatches, highlightMatches, isPaperUiRange, type DocumentSearchRequest } from './documentSearch'

export interface DocumentFindProps {
  kind?: 'note' | 'paper'
  request?: DocumentSearchRequest
  title?: RefObject<HTMLElement>
  content: RefObject<HTMLElement>
  markdown?: RefObject<HTMLElement>
  iframe?: RefObject<HTMLIFrameElement>
  editor?: RefObject<TiptapEditorRef>
  /** Rendered paper body whose visible text and shown translations are searched. */
  body?: RefObject<HTMLElement>
  recomputeKey?: string | number
  onSearchAll?: (query: string) => void
}

const findBarClosers = new Set<() => void>()

/** Closes every open find bar without moving focus; a dialog opening from the bar takes over. */
export function closeDocumentFindBars() {
  for (const close of [...findBarClosers]) close()
}

/** PDF panels and modal dialogs own Ctrl/Cmd+F; the page's own find handles every other target. */
function shortcutOwnedElsewhere(event: KeyboardEvent) {
  const target = event.target
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  return Boolean(
    element?.closest('[data-panel="pdf"], .sidebar-pdf-viewer, dialog[open], [role="dialog"][aria-modal="true"]'),
  )
}

interface FindActions {
  move(delta: number): void
  replace(all: boolean, value: string): void
}

function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229
}

// HTML notes can disclose content through classes and inline styles. Ignore transient decoration.
function changesSearchText(record: MutationRecord) {
  const { attributeName, oldValue, target } = record
  if (attributeName !== 'class' && attributeName !== 'style') return true
  const relevant = (value: string) =>
    attributeName === 'class'
      ? value
          .split(/\s+/)
          .filter((name) => name && !name.startsWith('mineru-'))
          .join(' ')
      : value.match(/(?:^|;)\s*(?:display|visibility|content-visibility)\s*:[^;]*/gi)?.join('')
  return relevant(oldValue ?? '') !== relevant((target as Element).getAttribute(attributeName) ?? '')
}

function selectedText(event: KeyboardEvent): string {
  const targetDocument = (event.target instanceof Node ? event.target.ownerDocument : null) ?? document
  const view = targetDocument.defaultView
  const selection = view?.getSelection?.() ?? targetDocument.getSelection?.() ?? window.getSelection()
  const pick = String(selection ?? '').trim()
  return pick && !/[\r\n]/.test(pick) ? pick : ''
}

export function DocumentFind({
  kind = 'note',
  request,
  title,
  content,
  markdown,
  iframe,
  editor,
  body,
  recomputeKey,
  onSearchAll,
}: DocumentFindProps) {
  const { t } = useTranslation()
  const paper = kind === 'paper'
  const [search, setSearch] = useState<{ query: string; passage?: boolean } | null>(request ?? null)
  const query = search?.query
  const [inputValue, setInputValue] = useState(request?.query ?? '')
  const [replacement, setReplacement] = useState('')
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [error, setError] = useState(false)
  const [result, setResult] = useState({ current: 0, total: 0, truncated: false, body: false })
  const input = useRef<HTMLInputElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const previous = useRef<HTMLElement | null>(null)
  const currentActions = useRef<() => FindActions | undefined>(() => undefined)
  const active = useRef<{ query: string; range: Range; index: number; clear(): void }>()
  const composingRef = useRef(false)
  const pendingSelect = useRef(false)
  const lastRequestId = useRef(request?.requestId)
  const passage = search?.passage
  const open = !!search && !passage

  const focusInput = useCallback(() => {
    input.current?.focus({ preventScroll: true })
    input.current?.select()
  }, [])

  const dismiss = useCallback(() => {
    setSearch(null)
    setReplacement('')
    setReplaceOpen(false)
    active.current?.clear()
    active.current = undefined
    previous.current = null
  }, [])

  const close = useCallback(() => {
    setSearch(null)
    setReplacement('')
    setReplaceOpen(false)
    const target = previous.current
    previous.current = null
    if (target?.isConnected && target !== target.ownerDocument.body) target.focus({ preventScroll: true })
    else
      (content.current?.querySelector<HTMLElement>('.tiptap') ?? content.current ?? iframe?.current)?.focus({
        preventScroll: true,
      })
  }, [content, iframe])

  useEffect(() => {
    if (!open) return
    findBarClosers.add(dismiss)
    return () => {
      findBarClosers.delete(dismiss)
    }
  }, [open, dismiss])

  useEffect(() => {
    setInputValue(query ?? '')
  }, [query])

  useEffect(() => {
    if (request?.requestId === undefined || request.requestId === lastRequestId.current) return
    lastRequestId.current = request.requestId
    previous.current = null
    setSearch(request)
    setInputValue(request.query)
    setReplaceOpen(false)
  }, [request])

  useEffect(() => {
    if (!pendingSelect.current) return
    pendingSelect.current = false
    focusInput()
  }, [inputValue, query, focusInput])

  useEffect(() => {
    if (open && previous.current) focusInput()
    const key = (event: KeyboardEvent) => {
      if (composing(event) || event.defaultPrevented) return
      const doc = event.currentTarget as Document
      const target = event.target
      const inBar = !!bar.current?.contains(target as Node)
      const blocked = shortcutOwnedElsewhere(event)
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
        if (blocked) return
        event.preventDefault()
        if (!inBar) {
          previous.current = (doc.activeElement as HTMLElement | null) ?? (document.activeElement as HTMLElement | null)
          const pick = selectedText(event)
          if (!open) {
            setSearch({ query: pick })
          } else if (pick) {
            setSearch({ query: pick })
            pendingSelect.current = true
          }
        }
        if (open || inBar) focusInput()
        return
      }
      if (blocked) return
      // A revealed passage has no bar; it only listens to Escape inside the note itself.
      if (
        !paper &&
        doc === document &&
        target !== document.body &&
        !content.current?.contains(target as Node) &&
        !inBar
      )
        return
      if (passage && event.key === 'Escape') {
        setSearch(null)
      } else if (open && event.key === 'Escape') {
        event.preventDefault()
        close()
      }
    }
    const listen = (doc: Document) => {
      doc.addEventListener('keydown', key)
      const surface = doc === document ? content.current : doc
      const dismiss = (event: Event) => {
        if (event.isTrusted) setSearch(null)
      }
      if (passage) {
        surface?.addEventListener('click', dismiss, true)
        if (!editor) surface?.addEventListener('input', dismiss, true)
      }
      return () => {
        doc.removeEventListener('keydown', key)
        surface?.removeEventListener('click', dismiss, true)
        surface?.removeEventListener('input', dismiss, true)
      }
    }
    const unbind = listen(document)
    // ProseMirror can apply a paste, split or undo without firing a DOM input event.
    const tiptap = passage && editor ? content.current?.querySelector<TiptapEditorHTMLElement>('.tiptap')?.editor : null
    // The editor emits update only when the document changed.
    const onUpdate = () => setSearch(null)
    tiptap?.on('update', onUpdate)
    const frame = iframe?.current
    let unbindFrame: (() => void) | undefined
    const bind = () => {
      unbindFrame?.()
      if (frame?.contentDocument) unbindFrame = listen(frame.contentDocument)
    }
    bind()
    frame?.addEventListener('load', bind)
    return () => {
      frame?.removeEventListener('load', bind)
      unbindFrame?.()
      tiptap?.off('update', onUpdate)
      unbind()
    }
  }, [open, passage, paper, content, iframe, editor, close, focusInput])

  useEffect(() => () => active.current?.clear(), [])

  useEffect(() => {
    setError(false)
    if (!query) {
      active.current?.clear()
      active.current = undefined
      setResult({ current: 0, total: 0, truncated: false, body: false })
      return
    }

    const frame = iframe?.current
    const scroller = content.current
    let root: HTMLElement | null | undefined
    let actions: FindActions | undefined
    let timer: number | undefined
    const scan = (center = false, resumeAt?: number) => {
      window.clearTimeout(timer)
      timer = undefined
      actions = undefined
      const prior = active.current?.query === query ? active.current : undefined
      active.current?.clear()
      active.current = undefined
      setError(false)
      if (paper) root = body?.current
      if (!root) {
        setResult({ current: 0, total: 0, truncated: false, body: false })
        return
      }
      const source = search === request ? request : undefined
      let matches = findMatches(root, query, source, paper ? { ignore: isPaperUiRange } : undefined)
      const bodyHit = matches.hits.length > 0
      const target = !bodyHit && !paper && source && !source.passage && title?.current ? title.current : root
      if (target !== root) matches = findMatches(target, query)
      const { hits, truncated } = matches
      const total = hits.length
      if (!total) {
        setResult({ current: 0, total, truncated, body: bodyHit })
        return
      }

      const highlight = highlightMatches(target, hits, scroller ?? undefined)
      let index = matches.index
      let shouldCenter = center || !prior
      if (resumeAt !== undefined) {
        index = Math.max(
          0,
          hits.findIndex((hit) => hit.start >= resumeAt),
        )
      } else if (prior) {
        // A live range follows DOM insertions. A new renderer replaces those nodes entirely.
        const same =
          target.contains(prior.range.startContainer) && !prior.range.collapsed
            ? hits.findIndex((hit) => hit.range.compareBoundaryPoints(Range.START_TO_START, prior.range) === 0)
            : -1
        if (same >= 0) index = same
        else if (!source?.passage) index = Math.min(prior.index, total - 1)
        else if (!shouldCenter) {
          const rect = hits[index].range.getBoundingClientRect()
          const top = rect.top - (scroller?.getBoundingClientRect().top ?? 0)
          shouldCenter = top + rect.height <= 0 || top >= (scroller?.clientHeight ?? frame?.clientHeight ?? 0)
        }
      }
      const show = (next: number, scroll: boolean) => {
        index = (next + total) % total
        const { range } = hits[index]
        active.current = { query, range, index, clear: highlight.clear }
        highlight.show(index, bodyHit && scroll)
        setResult({ current: index + 1, total, truncated, body: bodyHit })
        setError(false)
      }
      show(index, shouldCenter)
      actions = {
        move: (delta) => show(index + delta, true),
        replace(all, value) {
          if (!bodyHit || (all && truncated)) return
          if (!editor?.current?.replaceMatches(all ? hits : [hits[index]], value, all)) {
            setError(true)
            return
          }
          observer.takeRecords()
          scan(true, all ? 0 : hits[index].start + value.length)
        },
      }
    }
    const schedule = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => scan(), 80)
    }
    const observer = new MutationObserver((records) => {
      if (records.some(changesSearchText)) schedule()
    })
    // User actions flush pending input so replacements always use the latest query and document.
    currentActions.current = () => {
      if (timer !== undefined || observer.takeRecords().some(changesSearchText)) scan()
      return actions
    }
    const attach = () => {
      observer.disconnect()
      if (frame) {
        const doc = frame.contentDocument
        root = doc?.URL === frame.src ? doc.body : null
      } else {
        root = editor
          ? scroller?.querySelector<HTMLElement>('.tiptap')
          : markdown?.current?.querySelector<HTMLElement>('.markdown-renderer') ?? markdown?.current
      }
      // The paper scroller survives loading failures and retries that replace the body.
      const observed = paper ? scroller : root
      if (observed)
        observer.observe(observed, {
          childList: true,
          characterData: true,
          subtree: true,
          attributeOldValue: !!frame || paper,
          attributeFilter: frame
            ? ['open', 'hidden', 'aria-hidden', 'class', 'style']
            : paper
              ? ['open', 'hidden', 'aria-hidden', 'data-translations', 'class', 'style']
              : ['open', 'hidden', 'aria-hidden'],
        })
      if (search === request) scan(true)
      else if (active.current?.query === query) scan()
      else schedule()
    }
    frame?.addEventListener('load', attach)
    attach()
    return () => {
      window.clearTimeout(timer)
      observer.disconnect()
      frame?.removeEventListener('load', attach)
      currentActions.current = () => undefined
    }
  }, [query, search, request, content, markdown, iframe, editor, title, body, paper, recomputeKey])

  if (!open) return null
  const { current, total, truncated, body: bodyHit } = result
  const countLabel = !query
    ? ''
    : total
      ? t('{{current}} of {{total}}', { current, total: total + (truncated ? '+' : '') })
      : t('No matches')
  const label = t(paper ? 'Find in paper' : 'Find in note')
  return (
    <div
      ref={bar}
      role="search"
      aria-label={label}
      className="absolute right-2 top-2 z-30 flex w-[340px] max-w-[calc(100%-1rem)] flex-col gap-1.5 rounded-lg bg-popover p-1.5 text-foreground shadow-lg ring-1 ring-border [@media(pointer:coarse)]:w-[calc(100%-1rem)]"
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !composing(event.nativeEvent)) {
          event.preventDefault()
          if (event.target === input.current) currentActions.current()?.move(event.shiftKey ? -1 : 1)
          else currentActions.current()?.replace(false, replacement)
        }
      }}
    >
      <div className="flex items-center gap-0.5">
        <input
          role="searchbox"
          aria-keyshortcuts="Enter Shift+Enter"
          ref={input}
          className={cn(controlField, 'h-8 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:px-2')}
          aria-label={label}
          placeholder={label}
          value={inputValue}
          onChange={(e) => {
            const value = e.target.value
            setInputValue(value)
            const composingInput = composingRef.current || (e.nativeEvent as InputEvent).isComposing === true
            if (!composingInput) setSearch({ query: value })
          }}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false
            const value = e.currentTarget.value
            setInputValue(value)
            setSearch({ query: value })
          }}
        />
        <span role="status" className="min-w-12 shrink-0 text-center text-xs tabular-nums text-muted-foreground [@media(pointer:coarse)]:min-w-8">
          {countLabel}
        </span>
        <Tooltip hint="Shift+Enter">
          <button
            type="button"
            className={cn(controlBandButton, '[@media(pointer:coarse)]:size-10')}
            disabled={!total}
            aria-label={t('Previous match')}
            onClick={() => currentActions.current()?.move(-1)}
          >
            <ArrowUp />
          </button>
        </Tooltip>
        <Tooltip hint="Enter">
          <button
            type="button"
            className={cn(controlBandButton, '[@media(pointer:coarse)]:size-10')}
            disabled={!total}
            aria-label={t('Next match')}
            onClick={() => currentActions.current()?.move(1)}
          >
            <ArrowDown />
          </button>
        </Tooltip>
        {onSearchAll && (
          <Tooltip>
            <button
              type="button"
              className={cn(controlBandButton, '[@media(pointer:coarse)]:size-10')}
              aria-label={t('Search all notes and papers')}
              onClick={() => {
                const value = query ?? ''
                close()
                onSearchAll(value)
              }}
            >
              <Search />
            </button>
          </Tooltip>
        )}
        {editor && (
          <Tooltip>
            <button
              type="button"
              className={cn(controlBandButton, '[@media(pointer:coarse)]:size-10')}
              aria-label={t(replaceOpen ? 'Hide replace' : 'Replace')}
              aria-expanded={replaceOpen}
              onClick={() => setReplaceOpen((value) => !value)}
            >
              {replaceOpen ? <ChevronUp /> : <ChevronDown />}
            </button>
          </Tooltip>
        )}
        <Tooltip shortcut="Escape">
          <button
            type="button"
            className={cn(controlBandButton, '[@media(pointer:coarse)]:size-10')}
            aria-label={t('Close find')}
            onClick={close}
          >
            <X />
          </button>
        </Tooltip>
      </div>
      {editor && replaceOpen && (
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            className={cn(controlField, 'h-8 min-w-32 flex-1 [@media(pointer:coarse)]:h-10')}
            aria-label={t('Replace with')}
            placeholder={t('Replace with')}
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
          />
          <button
            type="button"
            className={controlButton}
            disabled={!bodyHit}
            onClick={() => currentActions.current()?.replace(false, replacement)}
          >
            {t('Replace current')}
          </button>
          <button
            type="button"
            className={controlButton}
            disabled={!bodyHit || truncated}
            onClick={() => currentActions.current()?.replace(true, replacement)}
          >
            {t('Replace all')}
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs">
          {t('Only editable text can be replaced')}
        </p>
      )}
      {truncated && <p className="text-xs">{t('Showing 2000 matches. Refine your search.')}</p>}
    </div>
  )
}
