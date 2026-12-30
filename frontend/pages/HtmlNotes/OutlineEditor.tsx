import { useRef, useState, type ReactNode } from 'react'
import { DndContext } from '@dnd-kit/core'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { useTranslation } from 'react-i18next'
import { ArrowDown, ArrowUp, ListPlus, Merge, Trash2 } from 'lucide-react'
import { controlField, controlIconButton, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { useSortableDrop } from '@/hooks/useSortableDrop'
import { cn } from '@/lib/utils'
import type { OutlineChapterDoc, OutlineDoc, OutlineFallback } from '../../services/api/types'
import { explainError } from '../../lib/providerErrors'
import { OutlineFallbackNotice } from './OutlineFallbackNotice'
import {
  addChapterAfter,
  canAddChapterAfter,
  deleteChapter,
  mergeWithNext,
  moveChapter,
  outlineHasBlankTitle,
  renameChapter,
} from './outlineEdit'
import { contentLabel } from '@/lib/contentLabel'

interface OutlineEditorProps {
  /** The outline the paused generation waits on. */
  outline: OutlineDoc
  /** Unsubmitted edits owned by the generating note, so switching notes does not discard them. */
  draft?: OutlineDoc
  onDraftChange?: (draft: OutlineDoc) => void
  onSubmit: (outline: OutlineDoc) => void
  /** The server's refusal of the last submit. */
  error?: string
  /** The outline is being submitted: editing stops. */
  submitting?: boolean
  /** Present when the outline was split deterministically instead of by the model. */
  fallback?: OutlineFallback | null
  /** Retry model outline generation while the review stays open. */
  onRetry?: () => void
  retrying?: boolean
  retryError?: string
  retryErrorCode?: string
}

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mmss = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return h > 0 ? `${h}:${mmss}` : mmss
}

function SortableChapterRow({
  chapter,
  locked,
  raised,
  children,
}: {
  chapter: OutlineChapterDoc
  locked: boolean
  raised: boolean
  children: ReactNode
}): JSX.Element {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: chapter.id,
    disabled: locked,
  })

  return (
    <li
      ref={setNodeRef}
      {...listeners}
      style={{ transform: transform ? `translateY(${transform.y}px)` : undefined, transition }}
      className={cn(
        'flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-2 py-1.5',
        raised && 'relative z-10',
        isDragging && 'bg-popover shadow-lg ring-1 ring-border',
      )}
    >
      {children}
    </li>
  )
}

/**
 * Editable chapter outline shown while a chaptered generation is paused: rename, drag or move, merge with the
 * next chapter, add (split) and delete chapters, then start generating from the edited outline.
 */
export function OutlineEditor({
  outline,
  draft: storedDraft,
  onDraftChange,
  onSubmit,
  error,
  submitting = false,
  fallback,
  onRetry,
  retrying = false,
  retryError,
  retryErrorCode,
}: OutlineEditorProps): JSX.Element {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(storedDraft ?? outline)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const updateDraft = (updater: (prev: OutlineDoc) => OutlineDoc) => {
    const next = updater(draftRef.current)
    draftRef.current = next
    setDraft(next)
    onDraftChange?.(next)
  }
  // An upward drop places the row earlier in DOM order while its siblings are still sliding past it.
  const [raisedId, setRaisedId] = useState<number | null>(null)
  const list = useRef<HTMLOListElement>(null)
  const { chapters } = draft
  const blank = outlineHasBlankTitle(draft)
  const locked = submitting || retrying
  const slideCount = (n: number) => (n === 1 ? t('1 slide') : t('{{count}} slides', { count: n }))

  const drop = useSortableDrop<number>({
    containerRef: list,
    items: chapters.map((chapter) => chapter.id),
    canMove: () => !locked,
    nameOf: (id) => chapters.find((chapter) => chapter.id === id)?.title || t('Chapter'),
    onMove: (activeId, overId) => {
      if (locked || overId == null) return
      updateDraft((prev) => {
        const toIndex = prev.chapters.findIndex((chapter) => chapter.id === overId)
        return moveChapter(prev, activeId, toIndex)
      })
    },
    onDragStart: setRaisedId,
  })

  return (
    <div className="space-y-4">
      {fallback && (
        <OutlineFallbackNotice
          fallback={fallback}
          onRetry={onRetry}
          retrying={retrying}
          error={retryError}
          errorCode={retryErrorCode}
        />
      )}
      <div>
        <input
          {...contentLabel(draft.lecture_title)}
          type="text"
          value={draft.lecture_title}
          onChange={(e) => updateDraft((prev) => ({ ...prev, lecture_title: e.target.value }))}
          aria-label={t('Lecture title')}
          disabled={locked}
          className={cn(controlField, 'h-9 font-serif text-base font-medium')}
        />
        <p className="mt-2 text-xs text-muted-foreground">
          {t(
            'Review the outline before the chapters are written. You can rename, reorder, merge, add or delete chapters.',
          )}
        </p>
      </div>

      <DndContext
        sensors={drop.sensors}
        collisionDetection={drop.collisionDetection}
        onDragStart={drop.onDragStart}
        onDragEnd={drop.onDragEnd}
        onDragCancel={() => setRaisedId(null)}
        accessibility={drop.accessibility}
      >
        <SortableContext items={chapters} strategy={verticalListSortingStrategy}>
          <ol
            ref={list}
            aria-label={t('Outline')}
            className="isolate space-y-2"
            onPointerUpCapture={drop.onPointerUpCapture}
            onKeyDown={drop.onKeyDown}
          >
            {chapters.map((chapter, index) => (
              <SortableChapterRow key={chapter.id} chapter={chapter} locked={locked} raised={raisedId === chapter.id}>
                <span className="w-5 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                  {index + 1}.
                </span>
                <input
                  {...contentLabel(chapter.title)}
                  type="text"
                  value={chapter.title}
                  onChange={(e) => updateDraft((prev) => renameChapter(prev, chapter.id, e.target.value))}
                  aria-label={t('Chapter title')}
                  aria-invalid={!chapter.title.trim()}
                  disabled={locked}
                  className={cn(controlField, 'h-8 min-w-48 flex-1')}
                />
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {slideCount(chapter.slide_keys.length)}
                </span>
                {chapter.time_range && (
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {`${formatClock(chapter.time_range[0])}–${formatClock(chapter.time_range[1])}`}
                  </span>
                )}
                <Tooltip>
                  <button
                    type="button"
                    aria-label={t('Move chapter up')}
                    disabled={locked || index === 0}
                    onClick={() => updateDraft((prev) => moveChapter(prev, chapter.id, index - 1))}
                    className={controlIconButton}
                  >
                    <ArrowUp aria-hidden="true" />
                  </button>
                </Tooltip>
                <Tooltip>
                  <button
                    type="button"
                    aria-label={t('Move chapter down')}
                    disabled={locked || index === chapters.length - 1}
                    onClick={() => updateDraft((prev) => moveChapter(prev, chapter.id, index + 1))}
                    className={controlIconButton}
                  >
                    <ArrowDown aria-hidden="true" />
                  </button>
                </Tooltip>
                <Tooltip>
                  <button
                    type="button"
                    aria-label={t('Merge with next chapter')}
                    disabled={locked || index === chapters.length - 1}
                    onClick={() => updateDraft((prev) => mergeWithNext(prev, chapter.id))}
                    className={controlIconButton}
                  >
                    <Merge aria-hidden="true" />
                  </button>
                </Tooltip>
                <Tooltip
                  hint={t('Adds a chapter after this one, taking the second half of its slides or recording')}
                >
                  <button
                    type="button"
                    aria-label={t('Add chapter after')}
                    disabled={locked || !canAddChapterAfter(chapter)}
                    onClick={() => updateDraft((prev) => addChapterAfter(prev, chapter.id, t('New chapter')))}
                    className={controlIconButton}
                  >
                    <ListPlus aria-hidden="true" />
                  </button>
                </Tooltip>
                <Tooltip hint={t('Delete chapter; its slides are left out of the note')}>
                  <button
                    type="button"
                    aria-label={t('Delete chapter')}
                    disabled={locked || chapters.length < 2}
                    onClick={() => updateDraft((prev) => deleteChapter(prev, chapter.id))}
                    className={controlIconButton}
                  >
                    <Trash2 aria-hidden="true" />
                  </button>
                </Tooltip>
              </SortableChapterRow>
            ))}
          </ol>
        </SortableContext>
      </DndContext>
      <span aria-live="polite" className="sr-only">
        {drop.announcement}
      </span>

      {draft.skipped_keys.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {draft.skipped_keys.length === 1
            ? t('1 slide left out of the note')
            : t('{{count}} slides left out of the note', { count: draft.skipped_keys.length })}
        </p>
      )}
      {error && !(fallback && error === retryError) && (
        <p role="alert" className="text-xs text-destructive">
          {explainError(error, t)}
        </p>
      )}

      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={locked || blank}
          onClick={() => onSubmit(draft)}
          className={controlPrimaryButton}
        >
          {t('Start generating')}
        </button>
        {blank && <span className="text-xs text-muted-foreground">{t('Every title needs a name.')}</span>}
      </div>
    </div>
  )
}
