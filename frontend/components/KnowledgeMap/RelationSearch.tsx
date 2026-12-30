import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { ContentText } from '@/components/ContentText'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { Link } from 'react-router-dom'
import { Loader2, Waypoints } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { controlButton, controlPrimaryButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import type { RelationScope, RelationSuggestion } from '../../services/api/knowledgeMapApi'
import type { TaskResult } from '../../services/api'
import { MapDialog } from './MapDialog'
import { ERROR_TEXT, relationKey, relationSentence } from './relationText'
import { suggestionRef, useRelationSearch, type SearchRun } from './useRelationSearch'

/** The worker's `current_step` values, as English keys of the locale files. */
const STEP_LABELS: Record<string, string> = {
  starting: 'Starting',
  pending: 'Waiting in line. The search starts when earlier tasks finish.',
  reading_notes: 'Reading your notes',
  finding: 'Looking for relations',
  saving: 'Saving the suggestions',
  completed: 'Saving the suggestions',
}

const BLOCKED_LABELS: Record<NonNullable<RelationSuggestion['blocked_reason']>, string> = {
  cycle: 'Cannot be accepted: it would create a cycle.',
  too_many_prerequisites: 'Cannot be accepted: this point already has the most prerequisites allowed.',
}

interface RelationSearchProps {
  scope: RelationScope
  /** The accepted relations changed, or may have: read the map again. */
  onGraphChanged: () => void
  className?: string
}

/**
 * "Find relations" for one note or course: the button (with the number of suggestions waiting) and
 * its dialog. The model is called only when the user starts a search.
 */
export function RelationSearch(props: RelationSearchProps): JSX.Element {
  return <ScopedRelationSearch key={`${props.scope.scope_type}:${props.scope.scope_id}`} {...props} />
}

function ScopedRelationSearch({ scope, onGraphChanged, className }: RelationSearchProps): JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const search = useRelationSearch(scope, onGraphChanged)
  const { suggestions, loading, loadError, run, deciding, decisionError, handledElsewhere } = search
  const running = run.status === 'running'
  const acceptable = suggestions.filter((item) => item.blocked_reason === null)
  // Decide only on a list known to be current.
  const held = deciding || loading || loadError !== null

  const show = (): void => {
    setOpen(true)
    if (!loading) void search.reload()
  }

  return (
    <>
      <button type="button" className={cn(controlButton, className)} aria-haspopup="dialog" onClick={show}>
        {running ? <Loader2 aria-hidden="true" className="animate-spin" /> : <Waypoints aria-hidden="true" />}
        {t('Find relations')}
        {suggestions.length > 0 && (
          <>
            <span
              aria-hidden="true"
              className="rounded-sm bg-foreground px-1.5 text-[11px] leading-4 text-background"
            >
              {suggestions.length}
            </span>
            <span className="sr-only">{t('{{count}} suggestions to review', { count: suggestions.length })}</span>
          </>
        )}
      </button>
      {open && (
        <MapDialog
          title={t('Find relations')}
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button variant="outline" onClick={() => setOpen(false)}>
                {t('Close')}
              </Button>
              <button
                type="button"
                className={cn(controlPrimaryButton, 'h-10 px-4')}
                disabled={running || deciding}
                onClick={() => void search.start()}
              >
                {running || run.status === 'idle' ? t('Find relations') : t('Search again')}
              </button>
            </>
          }
        >
          <p className="text-sm text-muted-foreground">
            {scope.scope_type === 'note'
              ? t('The model reads this note and suggests how its knowledge points relate. Nothing changes until you accept a suggestion.')
              : t('The model reads the notes of this course and suggests how their knowledge points relate. Nothing changes until you accept a suggestion.')}
          </p>
          <SearchStatus run={run} onRetry={search.retry} onCancel={search.cancel} />
          {handledElsewhere && (
            <p role="status" className="text-sm text-muted-foreground">
              {t('Some suggestions were handled elsewhere or replaced by a newer search. The list is up to date.')}
            </p>
          )}
          {decisionError && (
            <p role="alert" className={cn('text-sm', ERROR_TEXT)}>
              {explainError(decisionError, t)}
            </p>
          )}
          {loadError && (
            <div role="alert" className={cn('flex flex-wrap items-center gap-2 text-sm', ERROR_TEXT)}>
              <span className="break-words">
                {suggestions.length > 0 && `${t('The list could not be updated. It may be out of date.')} `}
                {explainError(loadError, t)}
              </span>
              <button type="button" className={controlButton} onClick={() => void search.reload()}>
                {t('Retry')}
              </button>
            </div>
          )}
          {loading && suggestions.length === 0 && (
            <p className="text-sm text-muted-foreground">{t('Loading...')}</p>
          )}
          {!loading && !loadError && suggestions.length === 0 && run.status === 'idle' && (
            <p className="text-sm text-muted-foreground">{t('No suggestions are waiting for your review.')}</p>
          )}
          {suggestions.length > 0 && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-medium text-foreground">
                  {t('{{count}} suggestions to review', { count: suggestions.length })}
                </h4>
                <button
                  type="button"
                  className={controlButton}
                  disabled={held || acceptable.length === 0}
                  onClick={() => void search.decide(acceptable.map(suggestionRef), [])}
                >
                  {t('Accept all')}
                </button>
              </div>
              <ul className="flex flex-col gap-2" aria-label={t('Suggested relations')}>
                {suggestions.map((item) => (
                  <Suggestion
                    key={relationKey(suggestionRef(item))}
                    item={item}
                    disabled={held}
                    onAccept={() => void search.decide([suggestionRef(item)], [])}
                    onReject={() => void search.decide([], [suggestionRef(item)])}
                  />
                ))}
              </ul>
            </>
          )}
        </MapDialog>
      )}
    </>
  )
}

function SearchStatus({
  run,
  onRetry,
  onCancel,
}: {
  run: SearchRun
  onRetry: () => void
  onCancel: () => void
}): JSX.Element | null {
  const { t } = useTranslation()
  if (run.status === 'idle') return null
  if (run.status === 'running') {
    const step = t(STEP_LABELS[run.step] ?? 'Starting')
    return (
      <div className="flex flex-col gap-1.5 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span role="status" className="text-foreground">{step}</span>
          {run.taskId && (
            <button type="button" className={controlButton} disabled={run.cancelling} onClick={onCancel}>
              {run.cancelling ? t('Cancelling...') : t('Cancel search')}
            </button>
          )}
        </div>
        <div
          role="progressbar"
          aria-label={step}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={run.percent}
          className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
        >
          <div className="h-full bg-foreground/70" style={{ width: `${run.percent}%` }} />
        </div>
        <span className="text-xs text-muted-foreground">
          {t('You can close this dialog; the search keeps running.')}
        </span>
        {run.cancelError && (
          <p role="alert" className={ERROR_TEXT}>
            {explainError(run.cancelError, t)}
          </p>
        )}
      </div>
    )
  }
  if (run.status === 'cancelled') {
    return <p role="status" className="text-sm text-foreground">{t('The search was cancelled.')}</p>
  }
  if (run.status === 'failed') {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm">
        <span className="min-w-0 break-words text-foreground">
          {explainError(run.message, t) || explainFailure('The relation search failed.', null, t)}
        </span>
        {run.noBalance && (
          <Link to="/tokens" className={controlButton}>
            {t('token_low_balance_action')}
          </Link>
        )}
        <button type="button" className={controlButton} onClick={onRetry}>
          {t('Retry')}
        </button>
      </div>
    )
  }
  return <SearchResult result={run.result} />
}

function SearchResult({ result }: { result: TaskResult }): JSX.Element {
  const { t } = useTranslation()
  let summary: string
  if ((result.point_count ?? 0) < 2) summary = t('A search needs at least two knowledge points in the notes.')
  else if (!result.suggested) summary = t('The search found no new relations.')
  else summary = t('The search finished.')
  return (
    <div role="status" className="text-sm text-foreground">
      <p>{summary}</p>
      {result.sources_truncated && (
        <p className="text-xs text-muted-foreground">
          {t('The notes are long, so only part of their text was read.')}
        </p>
      )}
    </div>
  )
}

function Suggestion({
  item,
  disabled,
  onAccept,
  onReject,
}: {
  item: RelationSuggestion
  disabled: boolean
  onAccept: () => void
  onReject: () => void
}): JSX.Element {
  const { t } = useTranslation()
  const reasonId = useId()
  const sentence = relationSentence(t, item.kind, item.from.term, item.to.term)
  return (
    <li className="flex flex-col gap-1.5 rounded-lg p-3 ring-1 ring-inset ring-foreground/15">
      <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{sentence}</p>
      <p className="text-xs text-muted-foreground">
        {t('Confidence {{value}}%', { value: item.confidence })}
        {' · '}
        {t('From {{title}}', { title: item.note.title })}
      </p>
      <blockquote
        {...contentLabel(item.quote)}
        className="border-l-2 border-foreground/20 pl-2 text-xs text-foreground/80 [overflow-wrap:anywhere]"
      >
        <ContentText text={item.quote} />
      </blockquote>
      {item.blocked_reason && (
        <p id={reasonId} className={cn('text-xs font-medium', ERROR_TEXT)}>
          {t(BLOCKED_LABELS[item.blocked_reason])}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          className={controlButton}
          disabled={disabled}
          aria-label={`${t('Reject')}: ${sentence}`}
          onClick={onReject}
        >
          {t('Reject')}
        </button>
        <button
          type="button"
          className={controlPrimaryButton}
          disabled={disabled || item.blocked_reason !== null}
          aria-label={`${t('Accept')}: ${sentence}`}
          aria-describedby={item.blocked_reason ? reasonId : undefined}
          onClick={onAccept}
        >
          {t('Accept')}
        </button>
      </div>
    </li>
  )
}
