import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ContentText } from '@/components/ContentText'
import { documentSections } from '@/lib/documentSections'
import { useMissingDefaults } from '../../hooks/usePurposeModelSelection'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { Loader2, MessageSquareQuote, RefreshCw, Square, Trash2 } from 'lucide-react'
import {
  controlButton,
  controlPrimaryButton,
  controlQuietButton,
  controlSegmentButton,
  controlSegmentTrack,
} from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { DeleteConfirmDialog, UNSAVED_RECOVERY } from '../DeleteConfirmDialog'
import { useTrashUndo } from '../../hooks/useTrashUndo'
import type { BranchAnchor, VibeRunContext } from './vibeAgents'
import { referenceOf } from './reference'
import { AgentStepTrail } from '../ChatInterface/AgentStepTrail'
import { DiagramView } from './DiagramView'
import { RetellBox, UnsavedRetellHint } from './RetellBox'
import { RetrySourceHint } from './RetrySourceHint'
import { plainSourceMarkers } from './sourceMarkers'
import { useNoteExplanation, type NoteExplanationState } from './useNoteExplanation'
import { noteRetellId, retellSession } from './vibeSessions'
import { useObservable, useOpenRetell, useVibeRuntime } from './vibeRuntime'
import { StudyComposer } from './StudyComposer'
import { StudySelectionToolbar } from './StudySelectionToolbar'
import { Whiteboard } from './Whiteboard'
import { contentLabel } from '@/lib/contentLabel'

interface ExplainViewProps {
  onOpen: (anchor: BranchAnchor, immediate: boolean, question?: string) => void
  taskId: string
  noteTitle: string
  noteMarkdown?: string
  /** Null until a model is chosen. */
  context: VibeRunContext | null
  readAttempt?: number
  /** The Vibe Study model selector, shown at the composer or beside Explain. */
  modelSlot?: ReactNode
  /** The thinking effort selector that belongs with the model selector. */
  effortSlot?: ReactNode
  /** Why the selected model cannot serve Vibe Study; null when it can. */
  unavailableReason?: string | null
}

/** Explains the whole open note: the stored explanation, or a new one generated on request. */
export function ExplainView(props: ExplainViewProps): JSX.Element {
  const { t } = useTranslation()
  const retelling = useOpenRetell([noteRetellId(props.taskId)])
  const content = useRef<HTMLDivElement>(null)
  const explanationState = useNoteExplanation(props.taskId, props.context, props.readAttempt)
  return (
    <>
      <div ref={content} className="min-h-0 flex-1 overflow-y-auto">
        <Lesson {...props} retelling={retelling} explanationState={explanationState} />
        <StudySelectionToolbar
          root={content}
          selector="[data-study-summary]"
          onAsk={(passage) => props.onOpen({ ...passage, source: 'explanation' }, false)}
        />
      </div>
      <div hidden={!!retelling} className="shrink-0 border-t border-border bg-background p-3">
        <StudyComposer
          label={t('Ask about this note')}
          placeholder={t('Ask anything about this note…')}
          disabled={!props.context}
          model={explanationState.explanation !== null ? props.modelSlot : undefined}
          effort={explanationState.explanation !== null ? props.effortSlot : undefined}
          onSend={(question) => props.onOpen({ text: question, source: 'question' }, true, question)}
        />
      </div>
    </>
  )
}

const SECTION_LIMIT = 6

function NoteOutline({ markdown }: { markdown?: string }) {
  const { t } = useTranslation()
  const headingId = useId()
  const sections = useMemo(() => (markdown ? documentSections(markdown) : []), [markdown])
  const remaining = sections.length - SECTION_LIMIT

  return (
    <>
      <h2 id={headingId} className="font-serif text-base font-medium">
        {sections.length
          ? t('See how these {{count}} sections fit together', { count: sections.length })
          : t('Map out the main idea of this note')}
      </h2>
      {sections.length > 0 && (
        <div className="max-w-full text-left text-sm">
          <ol role="list" aria-labelledby={headingId}>
            {sections.slice(0, SECTION_LIMIT).map((title) => (
              <li
                key={title}
                className="relative pb-2 pl-4 before:absolute before:left-1 before:top-2.5 before:h-full before:w-px before:bg-border last:pb-0 last:before:hidden"
              >
                <span
                  aria-hidden="true"
                  className="absolute left-1 top-2.5 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted-foreground"
                />
                <span {...contentLabel(title)}>{title}</span>
              </li>
            ))}
          </ol>
          {remaining > 0 && (
            <p className="mt-2 pl-4 text-xs text-muted-foreground">
              {t('{{count}} more sections', { count: remaining })}
            </p>
          )}
        </div>
      )}
    </>
  )
}

function Lesson({
  taskId,
  noteTitle,
  noteMarkdown,
  context,
  onOpen,
  modelSlot,
  effortSlot,
  unavailableReason,
  retelling,
  explanationState,
}: ExplainViewProps & { retelling: ReturnType<typeof useOpenRetell>; explanationState: NoteExplanationState }) {
  const { t } = useTranslation()
  const missingDefaults = useMissingDefaults()
  const { agents, documents } = useVibeRuntime()
  const {
    loading,
    explanation,
    generating,
    draft,
    steps,
    error,
    retryContext,
    readFailure,
    saveError,
    saving,
    unsaved,
    generate,
    stop,
    retrySave,
    deleteExplanation,
    reload,
  } = explanationState
  const [viewingPrevious, setViewingPrevious] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const retellId = noteRetellId(taskId)
  const { subject } = useObservable(useMemo(() => documents.retell(retellId), [documents, retellId]))
  const retellTarget = retelling?.target
  const restored =
    retellTarget?.kind === 'explanation'
      ? [explanation, explanation?.previous].find((version) => version?.created_at === retellTarget.created_at)
      : null
  useEffect(() => {
    if (restored && subject?.created_at !== restored.created_at) documents.holdSubject(retellId, restored)
  }, [documents, retellId, restored, subject])
  const notifyTrash = useTrashUndo(reload)
  const canGenerate = (context !== null || retryContext !== null) && !generating

  useEffect(() => {
    setViewingPrevious(false)
  }, [taskId])

  const regenerate = () => {
    setViewingPrevious(false)
    generate()
  }

  const handleDelete = async () => {
    if (isDeleting) return
    setIsDeleting(true)
    try {
      const deleteId = await deleteExplanation()
      setViewingPrevious(false)
      if (deleteId) notifyTrash('explanation', deleteId, t('Explanation of "{{title}}"', { title: noteTitle }))
      setConfirmDelete(false)
    } catch {
      // The hook shows the failure in the error banner.
    } finally {
      setIsDeleting(false)
    }
  }

  if (loading) {
    return (
      <p className="p-4 text-sm text-muted-foreground" role="status">
        {t('Loading...')}
      </p>
    )
  }

  const errorBanner = (error || saveError || readFailure) && (
    <div role="alert" className="space-y-1 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
      {saveError && (
        <div className="flex flex-wrap items-center gap-2">
          <span>{t('Explained, but it could not be saved: {{message}}', { message: explainError(saveError, t) })}</span>
          <button type="button" className={controlButton} disabled={saving} onClick={retrySave}>
            {t('Save again')}
          </button>
        </div>
      )}
      {readFailure && (
        <div className="flex flex-wrap items-center gap-2">
          <span>{explainFailure('The explanation could not be loaded.', readFailure.cause, t)}</span>
          <button type="button" className={controlButton} onClick={readFailure.retry}>
            {t('Retry')}
          </button>
        </div>
      )}
      {error && (
        <div className="space-y-1">
          <p>{explainError(error, t)}</p>
          <RetrySourceHint context={retryContext} current={context} />
        </div>
      )}
    </div>
  )

  if (generating) {
    const draftSummary = draft?.summary && plainSourceMarkers(draft.summary)
    return (
      <div className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            {draft?.drawing ? t('Drawing...') : t('Reading your lecture materials...')}
          </p>
          <button type="button" className={controlButton} onClick={stop}>
            <Square aria-hidden="true" />
            {t('Stop')}
          </button>
        </div>
        <AgentStepTrail steps={steps} live />
        {draftSummary && (
          <p {...contentLabel(draftSummary)} className="font-serif text-base leading-relaxed">
            <ContentText text={draftSummary} />
          </p>
        )}
        {draft?.diagram && <DiagramView diagram={draft.diagram} />}
      </div>
    )
  }

  if (!explanation) {
    if (readFailure) {
      return <div className="flex min-h-full flex-1 flex-col items-center justify-center px-6 py-5">{errorBanner}</div>
    }
    return (
      <div className="mx-auto flex min-h-full max-w-sm flex-col items-center justify-center gap-row px-4 py-block text-center [overflow-wrap:anywhere]">
        <NoteOutline markdown={noteMarkdown} />
        {errorBanner}
        <div className="space-y-tight">
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Tooltip>
              <button
                type="button"
                className={cn(controlPrimaryButton, 'h-auto min-h-8 max-w-full whitespace-normal')}
                disabled={!canGenerate}
                onClick={regenerate}
              >
                {t('Explain this note')}
              </button>
            </Tooltip>
            {modelSlot}
            {effortSlot}
          </div>
          {unavailableReason ? (
            <p role="status" className="text-xs text-destructive">
              {unavailableReason}
            </p>
          ) : (
            (context || !missingDefaults) && (
              <p className="text-xs text-muted-foreground">
                {context
                  ? t(
                      'The selected model will read your lecture materials and generate one explanation. This counts toward usage.',
                    )
                  : t('Choose a model for Vibe Study first.')}
              </p>
            )
          )}
        </div>
      </div>
    )
  }

  const previous = explanation.previous ?? null
  // An open retelling box keeps the version it retells.
  const held = retelling ? (restored ?? subject) : null
  const showingPrevious = held ? held.created_at === previous?.created_at : viewingPrevious && previous !== null
  const shown = held ?? (showingPrevious && previous ? previous : explanation)
  const showVersion = (old: boolean) => {
    setViewingPrevious(old)
    if (retelling && old !== showingPrevious) {
      agents.cancel(retellSession(retellId))
      documents.holdSubject(retellId, old && previous ? previous : explanation)
    }
  }
  const reference = referenceOf(shown.summary, shown.steps)
  const explore = (text: string) =>
    onOpen(
      {
        text,
        source: 'diagram',
        reference: [reference, shown.diagram?.title, shown.diagram?.alt].filter(Boolean).join('\n'),
      },
      true,
    )
  const summary = plainSourceMarkers(shown.summary)
  const original = (
    <>
      <p
        {...contentLabel(summary)}
        data-study-summary
        data-vibe-summary
        className="font-serif text-base leading-relaxed"
      >
        <ContentText text={summary} />
      </p>
      {shown.output_truncated && (
        <p role="status" className="rounded-lg bg-foreground/[0.05] p-3 text-sm text-muted-foreground">
          {t('The output reached its limit, so this explanation is incomplete.')}
        </p>
      )}
      {shown.diagram &&
        (shown.mode === 'steps' ? (
          <Whiteboard onExplore={explore} diagram={shown.diagram} steps={shown.steps} />
        ) : (
          <DiagramView guided onExplore={explore} diagram={shown.diagram} />
        ))}
      {!shown.diagram && shown.steps.length > 0 && (
        <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed" data-testid="explanation-steps">
          {shown.steps.map((step, index) => (
            <li {...contentLabel(plainSourceMarkers(step.say))} key={index}>
              {step.term && (
                <span {...contentLabel(step.term)} className="font-medium">
                  {step.term}:{' '}
                </span>
              )}
              {plainSourceMarkers(step.say)}
            </li>
          ))}
        </ol>
      )}
      {!shown.diagram && !shown.output_truncated && (
        <p className="text-sm text-muted-foreground">
          {t('The model drew no diagram this time. Regenerate to try again.')}
        </p>
      )}
    </>
  )

  return (
    <div className="space-y-4 p-4">
      {errorBanner}
      {previous && (
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label={t('Explanation version')} className={cn(controlSegmentTrack, 'flex-wrap')}>
            <Tooltip hint={t('Show the current explanation')}>
              <button
                type="button"
                className={controlSegmentButton}
                aria-pressed={!showingPrevious}
                onClick={() => showVersion(false)}
              >
                {t('Current version')}
              </button>
            </Tooltip>
            <Tooltip hint={t('Show the previous explanation')}>
              <button
                type="button"
                className={controlSegmentButton}
                aria-pressed={showingPrevious}
                onClick={() => showVersion(true)}
              >
                {t('Previous version')}
              </button>
            </Tooltip>
          </div>
          {showingPrevious && (
            <span className="text-xs text-muted-foreground">
              {t('Showing the previous version from {{date}}.', {
                date: new Date(shown.created_at).toLocaleString(),
              })}
            </span>
          )}
        </div>
      )}
      {shown.stale === null ? (
        <p role="status" className="rounded-lg bg-foreground/[0.05] p-3 text-sm text-muted-foreground">
          {t('It is unclear which version of the note this explanation was written for.')}
        </p>
      ) : (
        shown.stale && (
          <p role="status" className="rounded-lg bg-foreground/[0.05] p-3 text-sm text-muted-foreground">
            {showingPrevious
              ? t('The note changed after this version was written.')
              : t('The note changed after this explanation was written.')}
          </p>
        )
      )}
      {retelling ? (
        <RetellBox
          retellId={retellId}
          taskId={taskId}
          original={original}
          target={{ kind: 'explanation', created_at: shown.created_at }}
          stem={t('Retell in your own words the idea of the note "{{title}}".', { title: noteTitle })}
          context={context}
          mode={retelling.mode}
          unsaved={unsaved}
          onExplore={explore}
        />
      ) : (
        <>
          {original}
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
            <UnsavedRetellHint unsaved={unsaved}>
              <button
                type="button"
                className={controlQuietButton}
                disabled={!context || unsaved}
                onClick={() => {
                  documents.startRetell(retellId, 'retell')
                  documents.holdSubject(retellId, shown)
                }}
              >
                <MessageSquareQuote aria-hidden="true" />
                {t('Retell')}
              </button>
            </UnsavedRetellHint>
            <button type="button" className={controlQuietButton} disabled={!canGenerate} onClick={regenerate}>
              <RefreshCw aria-hidden="true" />
              {t('Regenerate')}
            </button>
            <Tooltip hint={t(saveError ? UNSAVED_RECOVERY : 'Moves this explanation to Trash for 7 days')}>
              <button
                type="button"
                className={controlQuietButton}
                aria-label={t('Delete explanation')}
                disabled={generating || isDeleting || saving || (unsaved && !saveError)}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 aria-hidden="true" />
                {t('Delete')}
              </button>
            </Tooltip>
            <span className="ml-auto text-xs text-muted-foreground">{explanation.model}</span>
          </div>
        </>
      )}
      <DeleteConfirmDialog
        isOpen={confirmDelete}
        noteTitle={noteTitle}
        dialogTitle={t('Delete explanation')}
        recovery={saveError ? 'unsaved' : 'trash'}
        isDeleting={isDeleting}
        onCancel={() => {
          if (!isDeleting) setConfirmDelete(false)
        }}
        onConfirm={() => void handleDelete()}
      />
    </div>
  )
}
