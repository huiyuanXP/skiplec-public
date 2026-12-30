import { useId, useRef, useState } from 'react'
import { DndContext } from '@dnd-kit/core'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { Loader2, Plus, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  controlBandButton,
  controlButton,
  controlField,
  controlQuietButton,
  focusRing,
  rowList,
} from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { Tooltip } from '@/components/ui/Tooltip'
import { useSortableDrop } from '@/hooks/useSortableDrop'
import {
  MAX_SUGGESTED_PROMPT_TEXT,
  MAX_SUGGESTED_PROMPTS,
  SUGGESTED_QUESTION_TEMPLATES,
  createSuggestedPromptId,
  useSuggestedPrompts,
  type SuggestedPrompt,
  type SuggestedPromptsController,
} from '@/hooks/useSuggestedPrompts'
import { contentLabel } from '@/lib/contentLabel'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'

const NEW_PROMPT_ID = '__new__'

interface SortablePromptRowProps {
  prompt: SuggestedPrompt
  editing: boolean
  draft: string
  disabled: boolean
  reorderDisabled: boolean
  raised: boolean
  onDraftChange: (value: string) => void
  onStartEdit: () => void
  onDelete: () => void
  onFinishEdit: (save: boolean) => void
}

function SortablePromptRow({
  prompt,
  editing,
  draft,
  disabled,
  reorderDisabled,
  raised,
  onDraftChange,
  onStartEdit,
  onDelete,
  onFinishEdit,
}: SortablePromptRowProps): JSX.Element {
  const { t } = useTranslation()
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: prompt.id,
    disabled: reorderDisabled,
  })

  if (editing) {
    return (
      <li ref={setNodeRef} className="flex h-11 items-center px-2">
        <input
          autoFocus
          value={draft}
          maxLength={MAX_SUGGESTED_PROMPT_TEXT}
          aria-label={t('Suggested question')}
          className={cn(controlField, 'h-9 py-0 [@media(pointer:coarse)]:h-10')}
          {...contentLabel(draft)}
          onChange={(event) => onDraftChange(event.target.value)}
          onBlur={() => onFinishEdit(true)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') {
              event.preventDefault()
              onFinishEdit(true)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              onFinishEdit(false)
            }
          }}
        />
      </li>
    )
  }

  return (
    <li
      ref={setNodeRef}
      {...listeners}
      style={{ transform: transform ? `translateY(${transform.y}px)` : undefined, transition }}
      className={cn(
        'flex min-h-11 select-none items-center gap-1 pl-3 pr-1.5',
        raised && 'relative z-10',
        (isDragging || raised) && 'rounded-md bg-popover shadow-lg',
      )}
    >
      <Tooltip>
        <button
          type="button"
          data-row-open=""
          aria-label={prompt.text}
          aria-describedby={attributes['aria-describedby']}
          disabled={disabled}
          onClick={onStartEdit}
          className={cn('min-w-0 flex-1 truncate rounded-md px-1 py-1 text-left text-sm text-foreground', focusRing)}
        >
          <span {...contentLabel(prompt.text)} className="block truncate">
            {prompt.text}
          </span>
        </button>
      </Tooltip>
      <Tooltip>
        <button
          type="button"
          aria-label={t('Delete suggested question: {{question}}', { question: prompt.text })}
          disabled={disabled}
          onClick={onDelete}
          className={cn(
            controlBandButton,
            'size-8 shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive [@media(pointer:coarse)]:size-10',
          )}
        >
          <Trash2 aria-hidden="true" />
        </button>
      </Tooltip>
    </li>
  )
}

export function SuggestedPromptsSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const controller = useSuggestedPrompts()
  return active ? <SuggestedPromptsEditor key={controller.owner} {...controller} /> : null
}

function SuggestedPromptsEditor({
  preferences, loading, ready, error, saveState, saveError, savePreferences, retrySave, refresh,
}: SuggestedPromptsController): JSX.Element {
  const { t } = useTranslation()
  const listRef = useRef<HTMLUListElement>(null)
  const [editingId, setEditingIdState] = useState<string | null>(null)
  const editingRef = useRef<SuggestedPrompt | null>(null)
  const [draft, setDraft] = useState('')
  const [raisedId, setRaisedId] = useState<string | null>(null)
  const limitMessageId = useId()
  const helpId = useId()

  const disabled = !ready
  const editing = editingId !== null
  const atLimit = preferences.prompts.length >= MAX_SUGGESTED_PROMPTS
  const ids = preferences.prompts.map((prompt) => prompt.id)
  const editingOutsideList = editingId !== null && !ids.includes(editingId)
  const drop = useSortableDrop<string>({
    containerRef: listRef,
    items: ids,
    canMove: () => !disabled && !editing,
    nameOf: (id) => preferences.prompts.find((prompt) => prompt.id === id)?.text ?? t('Suggested question'),
    onMove: (activeId, overId) => {
      if (disabled || editing || !overId || activeId === overId) return
      const afterTarget = ids.indexOf(activeId) < ids.indexOf(overId)
      void savePreferences({ kind: 'order', activeId, overId, afterTarget }).catch(() => undefined)
    },
    onDragStart: setRaisedId,
  })

  function startEdit(prompt: SuggestedPrompt): void {
    if (disabled) return
    editingRef.current = prompt
    setEditingIdState(prompt.id)
    setDraft(prompt.text)
  }

  function startNew(): void {
    if (atLimit || editing) return
    startEdit({ id: NEW_PROMPT_ID, text: '' })
  }

  function finishEdit(save: boolean): void {
    const prompt = editingRef.current
    if (!prompt) return
    editingRef.current = null
    setEditingIdState(null)
    const text = draft.trim()
    setDraft('')
    if (!save || !text || text === prompt.text) return
    const copyId = createSuggestedPromptId()
    if (prompt.id === NEW_PROMPT_ID) {
      void savePreferences({ kind: 'insert', prompt: { id: copyId, text } }).catch(() => undefined)
      return
    }
    void savePreferences({ kind: 'edit', prompt, text, copyId }).then((saved) => {
      // A second draft may already be open when the first edit gets its own row.
      if (editingRef.current?.id === prompt.id && saved.prompts.some(({ id }) => id === copyId)) {
        editingRef.current = { ...editingRef.current, id: copyId }
        setEditingIdState(copyId)
      }
    }).catch(() => undefined)
  }

  function deletePrompt(prompt: SuggestedPrompt): void {
    if (disabled) return
    void savePreferences({ kind: 'delete', prompt }).catch(() => undefined)
  }

  function restoreDefaults(): void {
    if (disabled) return
    void savePreferences([
      { kind: 'chapters', enabled: true, intent: 'defaults' },
      ...preferences.prompts.map((prompt) => ({ kind: 'delete' as const, prompt })),
    ]).catch(() => undefined)
  }

  function handleToggleFromChapters(checked: boolean): void {
    if (disabled) return
    void savePreferences((current) => ({ ...current, fromChapters: checked })).catch(() => undefined)
  }

  function retryLoad(): void {
    void refresh().catch(() => undefined)
  }

  function retryFailedSave(): void {
    void retrySave().catch(() => undefined)
  }

  const canRestore = preferences.fromChapters && preferences.prompts.length === 0

  let status: JSX.Element | null = null
  if (loading && !ready) {
    status = (
      <span className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        {t('Loading...')}
      </span>
    )
  } else if (error) {
    status = (
      <>
        <span role="alert" className="text-sm text-destructive" aria-description={explainError(error, t)}>
          {t('Suggested question preferences are unavailable')}
        </span>
        <button type="button" className={controlButton} onClick={retryLoad}>
          {t('Retry')}
        </button>
      </>
    )
  } else if (saveState === 'saving') {
    status = (
      <span className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        {t('Saving')}
      </span>
    )
  } else if (saveState === 'failed') {
    status = (
      <>
        <span className="text-sm text-destructive">{t('Changes not saved')}</span>
        <button type="button" className={controlButton} onClick={retryFailedSave}>
          {t('Retry')}
        </button>
      </>
    )
  }

  return (
    <PageSection
      title={t('Suggested questions')}
      note={t('An empty chat shows your questions first, then chapter suggestions. Drag to reorder or click to edit.')}
      aria-busy={loading}
      actions={
        <>
          {status}
          <button
            type="button"
            className={controlQuietButton}
            disabled={disabled || canRestore}
            onClick={restoreDefaults}
          >
            {t('Restore defaults')}
          </button>
        </>
      }
    >
      {(error || saveState === 'failed') && <SectionNotice kind="failed" />}
      <div className="grid gap-row">
        <label className="flex cursor-pointer items-start gap-row">
          <input
            type="checkbox"
            role="switch"
            aria-label={t('Suggest from chapters')}
            aria-describedby={helpId}
            checked={preferences.fromChapters}
            disabled={disabled}
            onChange={(event) => handleToggleFromChapters(event.target.checked)}
            className="mt-0.5 size-4 shrink-0 accent-foreground"
          />
          <span className="grid gap-tight">
            <span className="text-sm font-medium text-foreground">{t('Suggest from chapters')}</span>
            <span id={helpId} className="text-sm text-muted-foreground">
              {t('Built from chapter headings in your browser; no model call and no cost.')}
            </span>
          </span>
        </label>
        {saveState === 'failed' && (
          <p role="alert" className="text-sm text-destructive">
            {explainFailure(t('Failed to save suggested questions.'), saveError, t)}
          </p>
        )}
      </div>

      <div className="grid gap-tight">
        <div className="overflow-hidden rounded-lg bg-card ring-1 ring-border">
          <DndContext
            sensors={drop.sensors}
            collisionDetection={drop.collisionDetection}
            onDragStart={drop.onDragStart}
            onDragEnd={(event) => {
              setRaisedId(null)
              drop.onDragEnd(event)
            }}
            onDragCancel={() => setRaisedId(null)}
            accessibility={drop.accessibility}
          >
            <SortableContext items={ids} strategy={verticalListSortingStrategy}>
              <ul
                ref={listRef}
                aria-label={t('Custom suggested questions')}
                className={rowList}
                onPointerUpCapture={drop.onPointerUpCapture}
                onKeyDown={drop.onKeyDown}
              >
                {preferences.prompts.map((prompt) => (
                  <SortablePromptRow
                    key={prompt.id}
                    prompt={prompt}
                    editing={editingId === prompt.id}
                    draft={draft}
                    disabled={disabled}
                    reorderDisabled={disabled || editing}
                    raised={raisedId === prompt.id}
                    onDraftChange={setDraft}
                    onStartEdit={() => startEdit(prompt)}
                    onDelete={() => deletePrompt(prompt)}
                    onFinishEdit={finishEdit}
                  />
                ))}
              </ul>
            </SortableContext>
          </DndContext>
          <span aria-live="polite" className="sr-only">
            {drop.announcement}
          </span>
          {editingOutsideList && (
            <div className="flex h-11 items-center border-t border-border px-2">
              <input
                autoFocus
                value={draft}
                maxLength={MAX_SUGGESTED_PROMPT_TEXT}
                aria-label={t('Suggested question')}
                className={cn(controlField, 'h-9 py-0 [@media(pointer:coarse)]:h-10')}
                {...contentLabel(draft)}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => finishEdit(true)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    finishEdit(true)
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    finishEdit(false)
                  }
                }}
              />
            </div>
          )}
          {!editingOutsideList && (
            <button
              type="button"
              disabled={disabled || editing || atLimit}
              aria-describedby={atLimit ? limitMessageId : undefined}
              onClick={startNew}
              className={cn(
                'flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left text-sm text-foreground/70 transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 [@media(pointer:coarse)]:min-h-12',
                preferences.prompts.length > 0 && 'border-t border-border',
                focusRing,
              )}
            >
              <Plus className="size-4 shrink-0" aria-hidden="true" />
              {t('Add a question')}
            </button>
          )}
          {atLimit && (
            <p id={limitMessageId} className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
              {t('You can keep up to {{count}} suggested questions.', { count: MAX_SUGGESTED_PROMPTS })}
            </p>
          )}
        </div>
      </div>

      <div className="grid gap-tight">
        <h3 className="text-xs text-muted-foreground">{t('From chapter headings (shown after yours)')}</h3>
        <ul className="rounded-lg text-muted-foreground ring-1 ring-border" aria-label={t('Suggest from chapters')}>
          {SUGGESTED_QUESTION_TEMPLATES.map((template) => {
            const [before, after] = t(template).split('{{section}}')
            return (
              <li key={template} className="truncate border-b border-border px-4 py-2.5 text-sm last:border-0">
                {before}…{after}
              </li>
            )
          })}
        </ul>
      </div>
    </PageSection>
  )
}
