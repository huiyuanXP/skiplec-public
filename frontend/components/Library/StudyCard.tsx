import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import {
  type NoteProgress,
  type PaperProgress,
  type PaperReaderParseStatus,
} from '@/services/api'
import {
  chapterReadLabel,
  chapterReadStatus,
  chapterTitleLabel,
  completedReadChapters,
  quizComplete,
  quizCountLabel,
  readChaptersLabel,
  scoreLabel,
  type ChapterProgress,
} from '@/lib/chapterProgress'
import { accountSession } from '@/lib/accountSession'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { ProgressRing } from '@/components/ui/ProgressRing'
import {
  invalidateStudyCache,
  loadStudyData,
  readStudyCache,
  studyKey,
  type StudyData,
} from './studyData'

interface StudyState {
  key: string
  status: 'loading' | 'ready' | 'error'
  data?: StudyData
}

const EMPTY_READS = { taskId: null as string | null, reads: [] as number[] }

export interface StudyCardProps {
  kind: 'note' | 'paper'
  /** Progress resource id: a note task id or a paper id. */
  id: string
  title: string
  /** Live reading progress of the note open on the page; it overrides the loaded read fractions. */
  liveNoteProgress?: ChapterProgress
  /** Parse state of a paper; parsing and failed papers show a status line instead of the ring. */
  parseStatus?: PaperReaderParseStatus
}

function noteSummary(progress: NoteProgress, liveReads: readonly number[] | null) {
  const chapters = [...progress.chapters].sort((a, b) => a.index - b.index)
  const byIndex = new Map(chapters.map((chapter) => [chapter.index, chapter]))
  const total = Math.max(chapters.length, liveReads?.length ?? 0)
  const readAt = (index: number) =>
    liveReads ? (liveReads[index] ?? 0) : (byIndex.get(index)?.read_fraction ?? 0)
  const reads = Array.from({ length: total }, (_, index) => readAt(index))
  const readDone = completedReadChapters(reads)
  const finished = chapters.filter((chapter) => quizComplete(chapter.quiz))
  const score = finished.reduce((sum, chapter) => sum + (chapter.quiz?.correct ?? 0), 0)
  const scoreTotal = finished.reduce((sum, chapter) => sum + (chapter.quiz?.total ?? 0), 0)
  let lastIndex = -1
  for (let index = total - 1; index >= 0; index -= 1) {
    if (reads[index] > 0) {
      lastIndex = index
      break
    }
  }
  return {
    total,
    readDone,
    quizDone: finished.length,
    score,
    scoreTotal,
    lastIndex,
    lastRead: lastIndex >= 0 ? reads[lastIndex] : 0,
    lastTitle: lastIndex >= 0 ? (byIndex.get(lastIndex)?.title ?? '') : '',
  }
}

function NoteBody({ progress, liveReads }: { progress: NoteProgress; liveReads: readonly number[] | null }) {
  const { t } = useTranslation()
  const summary = noteSummary(progress, liveReads)
  const readFraction = summary.total > 0 ? summary.readDone / summary.total : 0
  const quizFraction = summary.total > 0 ? summary.quizDone / summary.total : 0
  return (
    <>
      <div data-study-rings="" className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="flex items-center gap-1.5 whitespace-nowrap">
          <ProgressRing size={36} value={readFraction} label={t('Reading progress')} />
          <span className="tabular-nums text-muted-foreground">
            {readChaptersLabel(summary.readDone, summary.total, t)}
          </span>
        </div>
        <div className="flex items-center gap-1.5 whitespace-nowrap">
          <ProgressRing size={36} value={quizFraction} label={t('Quiz progress')} />
          <span className="tabular-nums text-muted-foreground">
            {quizCountLabel(summary.quizDone, summary.total, t)}
          </span>
        </div>
        {summary.quizDone > 0 && (
          <span data-study-score="" className="whitespace-nowrap tabular-nums text-muted-foreground">
            {scoreLabel(summary.score, summary.scoreTotal, t)}
          </span>
        )}
      </div>
      <p data-study-last-read="" className="text-muted-foreground">
        {summary.lastIndex >= 0
          ? `${t('Last read')} ${chapterTitleLabel(summary.lastTitle, t)} · ${chapterReadLabel(summary.lastRead, t)}`
          : t('Not read yet')}
      </p>
    </>
  )
}

function PaperBody({ progress }: { progress: PaperProgress }) {
  const { t } = useTranslation()
  const fraction = Math.min(1, Math.max(0, Number.isFinite(progress.read_fraction) ? progress.read_fraction : 0))
  const status = chapterReadStatus(fraction)
  const label =
    status === 'done'
      ? t('Read')
      : status === 'in_progress'
        ? t('Read to {{percent}}%', { percent: Math.round(fraction * 100) })
        : t('Unread')
  return (
    <div data-study-rings="" className="flex items-center gap-1.5 whitespace-nowrap">
      <ProgressRing size={36} value={fraction} label={t('Reading progress')} />
      <span className="tabular-nums text-muted-foreground">{label}</span>
    </div>
  )
}

/** Progress of one note or paper shown in the library's hover card. */
export function StudyCard({
  kind,
  id,
  title,
  liveNoteProgress,
  parseStatus = 'completed',
}: StudyCardProps): JSX.Element {
  const { t } = useTranslation()
  const getKey = () => studyKey(kind, id)
  const key = useSyncExternalStore(accountSession.subscribe, getKey, getKey)
  const liveSource = kind === 'note' ? liveNoteProgress?.source : undefined
  const subscribe = useCallback(
    (listener: () => void) => (liveSource ? liveSource.subscribe(listener) : () => undefined),
    [liveSource],
  )
  const getSnapshot = useCallback(
    () => (liveSource ? liveSource.get() : EMPTY_READS),
    [liveSource],
  )
  const liveSnapshot = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_READS)
  const liveMatches = Boolean(
    kind === 'note' &&
      liveNoteProgress &&
      liveNoteProgress.taskId === id &&
      liveSnapshot.taskId === id &&
      liveSnapshot.reads.length > 0,
  )
  const bypassCache = Boolean(kind === 'note' && liveNoteProgress?.taskId === id)
  const parsePending = kind === 'paper' && parseStatus !== 'completed'

  const [state, setState] = useState<StudyState>(() => {
    const cached = bypassCache || parsePending ? undefined : readStudyCache(kind, id)
    return cached ? { key, status: 'ready', data: cached } : { key, status: 'loading' }
  })

  useEffect(() => {
    if (parsePending) return
    let cancelled = false
    if (bypassCache) {
      invalidateStudyCache(kind, id)
    } else {
      const cached = readStudyCache(kind, id)
      if (cached) {
        setState({ key, status: 'ready', data: cached })
        return
      }
    }
    setState({ key, status: 'loading' })
    loadStudyData(kind, id, { cache: !bypassCache }).then(
      (data) => {
        if (!cancelled) setState({ key, status: 'ready', data })
      },
      () => {
        if (!cancelled) setState({ key, status: 'error' })
      },
    )
    return () => {
      cancelled = true
    }
  }, [key, kind, id, bypassCache, parsePending])

  const current = state.key === key ? state : { key, status: 'loading' as const }
  const liveReads = liveMatches ? liveSnapshot.reads : null

  return (
    <div data-study-card={kind} className="space-y-1">
      <p
        {...contentLabel(title)}
        className={cn('font-medium leading-5 text-foreground', kind === 'note' && 'font-serif')}
      >
        {title}
      </p>
      {parsePending && parseStatus === 'parsing' && (
        <p data-study-parse="" className="text-muted-foreground">
          {t('Parsing, not readable yet')}
        </p>
      )}
      {parsePending && parseStatus === 'failed' && (
        <p data-study-parse="" className="text-muted-foreground">
          {t('Parsing failed, not readable yet')}
        </p>
      )}
      {!parsePending && current.status === 'error' && (
        <p data-study-error="" className="text-muted-foreground">
          {t('Could not read progress')}
        </p>
      )}
      {!parsePending && current.status === 'ready' && current.data && kind === 'note' && (
        <NoteBody progress={current.data as NoteProgress} liveReads={liveReads} />
      )}
      {!parsePending && current.status === 'ready' && current.data && kind === 'paper' && (
        <PaperBody progress={current.data as PaperProgress} />
      )}
    </div>
  )
}
