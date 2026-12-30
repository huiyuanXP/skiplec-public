import { ContentText } from '@/components/ContentText'
import { FormEvent, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { explainError } from '@/lib/providerErrors'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { controlButton, controlField, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { newSubmissionId } from '@/lib/submissionId'
import { cn } from '@/lib/utils'
import { describeApiError } from '../lib/describeApiError'
import { apiService, type Course } from '../services/api'
import { ApiError } from '../services/api/client'
import { pointConflict, type KnowledgeKind, type KnowledgePoint } from '../services/api/knowledgeApi'

export const KNOWLEDGE_KINDS: KnowledgeKind[] = ['concept', 'memory', 'procedure', 'design']

/** Display labels of the kinds; each is a key of the locale files. */
export const KNOWLEDGE_KIND_LABELS: Record<KnowledgeKind, string> = {
  memory: 'Memory',
  concept: 'Concept',
  procedure: 'Procedure',
  design: 'Design',
}

const MAX_TERM_CHARS = 256
const MAX_DEFINITION_CHARS = 2000
const noticeBlock =
  'flex min-w-0 flex-col items-start gap-2 rounded-md bg-foreground/[0.05] p-3 text-sm [overflow-wrap:anywhere]'

interface Values {
  term: string
  kind: KnowledgeKind
  definition: string
  courseId: string | null
}

/** The fields of an edit that differ from the stored content; sent as the PATCH body. */
interface EditChanges {
  term?: string
  kind?: KnowledgeKind
  definition?: string
  course_id?: string | null
}

/** The content the fields do not show: swapping it with them keeps both. */
interface Aside {
  source: 'mine' | 'latest'
  values: Values
}

type Notice =
  | { reason: 'term_exists'; point: KnowledgePoint }
  | { reason: 'term_in_trash'; point: KnowledgePoint }
  | { reason: 'version_changed'; point: KnowledgePoint }
  | { reason: 'in_trash' }
  | { reason: 'not_found' }
  | { reason: 'purged' }

type TermNotice = Extract<Notice, { reason: 'term_exists' | 'term_in_trash' | 'purged' }>

function isTermNotice(notice: Notice | null): notice is TermNotice {
  return notice !== null && (notice.reason === 'term_exists' || notice.reason === 'term_in_trash' || notice.reason === 'purged')
}

function valuesOf({ term, kind, definition, course_id }: KnowledgePoint): Values {
  return { term, kind, definition, courseId: course_id ?? null }
}

/** The fields of `form` that differ from the stored content. */
function changedFields(form: Values, stored: Values): EditChanges {
  const term = form.term.trim()
  const definition = form.definition.trim()
  const courseId = form.courseId ?? null
  const storedCourseId = stored.courseId ?? null
  return {
    ...(term !== stored.term && { term }),
    ...(form.kind !== stored.kind && { kind: form.kind }),
    ...(definition !== stored.definition.trim() && { definition }),
    ...(courseId !== storedCourseId && { course_id: courseId }),
  }
}

/** The latest stored content with the user's edited fields on top. */
function mergeValues(latest: Values, changes: EditChanges): Values {
  return {
    term: changes.term ?? latest.term,
    kind: changes.kind ?? latest.kind,
    definition: changes.definition ?? latest.definition,
    courseId: changes.course_id === undefined ? latest.courseId : changes.course_id,
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.statusCode === 404
}

interface KnowledgePointFormDialogProps {
  /** The stored point to edit; omitted to create one. */
  point?: KnowledgePoint
  /** Prefills the term of a new point, e.g. with a note selection. */
  initialTerm?: string
  sourceTaskId?: string
  /** Called after each write: create, save or restore. */
  onChanged: () => void
  /** Called after an edit is saved, with what the page needs to offer Undo. */
  onSaved?: (result: { term: string; change_id: string | null }) => void
  onClose: () => void
}

/** Term, kind, definition and course of one knowledge point, for creating a point or editing a stored one. */
export function KnowledgePointFormDialog({
  point,
  initialTerm = '',
  sourceTaskId,
  onChanged,
  onSaved,
  onClose,
}: KnowledgePointFormDialogProps): JSX.Element {
  const { t } = useTranslation()
  const formId = useId()
  /** The stored point being edited; null while creating. */
  const [saved, setSaved] = useState<KnowledgePoint | null>(point ?? null)
  const [form, setForm] = useState<Values>(
    point ? valuesOf(point) : { term: initialTerm, kind: 'concept', definition: '', courseId: null },
  )
  const [courses, setCourses] = useState<Course[] | null>(null)
  const [coursesFailed, setCoursesFailed] = useState(false)
  const [kindChosen, setKindChosen] = useState(false)
  const [aside, setAside] = useState<Aside | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busy, setBusy] = useState<'save' | 'restore' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submissionId, setSubmissionId] = useState(newSubmissionId)
  const definitionRef = useRef<HTMLTextAreaElement>(null)
  /** Set synchronously so a second click cannot start another request while one is in flight. */
  const inFlightRef = useRef(false)
  /** A conflict exposed content that changed on the server; closing reports it once. */
  const staleRef = useRef(false)

  useEffect(() => {
    let active = true
    apiService
      .listCourses()
      .then((list) => {
        if (active) setCourses(list)
      })
      .catch(() => {
        if (active) setCoursesFailed(true)
      })
    return () => {
      active = false
    }
  }, [])

  const chosenCourseId = (courseId: string | null): string | null => {
    if (!courseId) return null
    if (courses === null || coursesFailed) return courseId
    return courses.some((course) => course.id === courseId) ? courseId : null
  }

  const courseLabel = (courseId: string | null): string => {
    if (!courseId) return t('No course')
    const found = courses?.find((course) => course.id === courseId)
    if (found) return found.name
    return courses === null || coursesFailed ? courseId : t('No course')
  }

  const existingCourse =
    form.courseId === null ? null : courses?.find((course) => course.id === form.courseId) ?? null
  const showRawCourse = form.courseId !== null && existingCourse === null && (courses === null || coursesFailed)
  const courseSelectValue = existingCourse?.id ?? (showRawCourse ? form.courseId ?? '' : '')

  const openStored = (stored: KnowledgePoint) => {
    // Fields the user left alone take the stored content, so swapping changes only what they entered.
    const mine: Values = {
      term: stored.term,
      kind: kindChosen ? form.kind : stored.kind,
      definition: form.definition.trim() || stored.definition,
      courseId: form.courseId ?? stored.course_id ?? null,
    }
    setSaved(stored)
    setForm(valuesOf(stored))
    setAside(Object.keys(changedFields(mine, valuesOf(stored))).length ? { source: 'mine', values: mine } : null)
    setNotice(null)
    definitionRef.current?.focus()
  }

  const restoreAndOpen = async (held: KnowledgePoint) => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setBusy('restore')
    setError(null)
    let refused: unknown
    try {
      await apiService.restoreTrashItem('knowledge_point', held.id)
      onChanged()
    } catch (failure) {
      refused = failure
    }
    try {
      // A readable point is restored, whether by this request or an earlier one.
      const restored = await apiService.getKnowledgePoint(held.id)
      if (refused) onChanged()
      openStored(restored)
    } catch (failure) {
      if (isNotFound(refused) && isNotFound(failure)) setNotice({ reason: 'purged' })
      else setError(describeApiError(refused ?? failure, 'knowledge-point-restore'))
    } finally {
      inFlightRef.current = false
      setBusy(null)
    }
  }

  const finishEdit = (result: KnowledgePoint & { change_id: string | null }) => {
    staleRef.current = false
    onChanged()
    onSaved?.({ term: result.term, change_id: result.change_id ?? null })
    onClose()
  }

  const finishCreate = () => {
    staleRef.current = false
    onChanged()
    onClose()
  }

  const requestClose = () => {
    if (inFlightRef.current) return
    if (staleRef.current) {
      staleRef.current = false
      onChanged()
    }
    onClose()
  }

  const createDraft = () => {
    const courseId = chosenCourseId(form.courseId)
    return {
      term: form.term.trim(),
      kind: form.kind,
      definition: form.definition.trim() || undefined,
      submission_id: submissionId,
      ...(sourceTaskId && { source_task_id: sourceTaskId }),
      ...(courseId && { course_id: courseId }),
    }
  }

  const applySaveFailure = (
    failure: unknown,
    savedAtSave: KnowledgePoint | null,
    changes: EditChanges | null,
  ) => {
    const conflict = pointConflict(failure)
    if (conflict) {
      if (savedAtSave && conflict.reason === 'version_changed') {
        staleRef.current = true
        const latest = valuesOf(conflict.point)
        // Untouched fields follow the latest content; the user's edits stay.
        setForm(mergeValues(latest, changes ?? {}))
        setSaved(conflict.point)
        setAside({ source: 'latest', values: latest })
        setNotice({ reason: 'version_changed', point: conflict.point })
        return
      }
      if (savedAtSave && conflict.reason === 'in_trash') {
        staleRef.current = true
        setNotice({ reason: 'in_trash' })
        return
      }
      if (conflict.reason === 'term_exists' || conflict.reason === 'term_in_trash') {
        setNotice({ reason: conflict.reason, point: conflict.point })
        return
      }
    }
    if (savedAtSave && isNotFound(failure)) {
      staleRef.current = true
      setSaved(null)
      setAside(null)
      setSubmissionId(newSubmissionId())
      setNotice({ reason: 'not_found' })
      return
    }
    setError(describeApiError(failure, 'knowledge-point-save'))
  }

  const submit = async () => {
    const term = form.term.trim()
    if (!term || inFlightRef.current) return
    const changes = saved ? changedFields(form, valuesOf(saved)) : null
    if (saved && changes && !Object.keys(changes).length) {
      requestClose()
      return
    }
    inFlightRef.current = true
    setBusy('save')
    setError(null)
    setNotice(null)
    try {
      if (saved) {
        const result = await apiService.updateKnowledgePoint(saved.id, {
          base_version: saved.version,
          ...(changes ?? {}),
        })
        finishEdit(result)
      } else {
        await apiService.createKnowledgePoint(createDraft())
        finishCreate()
      }
    } catch (failure) {
      applySaveFailure(failure, saved, changes)
      setBusy(null)
    } finally {
      inFlightRef.current = false
    }
  }

  const restoreAndSave = async () => {
    if (!saved || inFlightRef.current) return
    const point = saved
    inFlightRef.current = true
    setBusy('restore')
    setError(null)
    let restoreFailed = false
    let restoreRefused: unknown
    try {
      await apiService.restoreTrashItem('knowledge_point', point.id)
    } catch (failure) {
      restoreFailed = true
      restoreRefused = failure
    }
    let latest: KnowledgePoint
    try {
      latest = await apiService.getKnowledgePoint(point.id)
    } catch (failure) {
      inFlightRef.current = false
      if (restoreFailed && !isNotFound(restoreRefused)) {
        setError(describeApiError(restoreRefused, 'knowledge-point-restore'))
      } else if (isNotFound(failure)) {
        staleRef.current = true
        setSaved(null)
        setAside(null)
        setSubmissionId(newSubmissionId())
        setNotice({ reason: 'not_found' })
      } else {
        setError(describeApiError(failure, 'knowledge-point-restore'))
      }
      setBusy(null)
      return
    }
    const changes = changedFields(form, valuesOf(point))
    if (!Object.keys(changes).length) {
      inFlightRef.current = false
      staleRef.current = false
      onChanged()
      onClose()
      return
    }
    try {
      setBusy('save')
      const result = await apiService.updateKnowledgePoint(point.id, {
        base_version: latest.version,
        ...changes,
      })
      finishEdit(result)
    } catch (failure) {
      applySaveFailure(failure, point, changes)
      setBusy(null)
    } finally {
      inFlightRef.current = false
    }
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    void submit()
  }

  const swapAside = ({ source, values }: Aside) => {
    setAside({ source: source === 'mine' ? 'latest' : 'mine', values: form })
    setForm(values)
  }

  const termNotice = isTermNotice(notice) ? notice : null
  const changedElsewhere = notice?.reason === 'version_changed' && aside?.source === 'latest'
  const actionButton = (label: string, run: () => void) => (
    <Tooltip>
      <button type="button" className={controlButton} disabled={busy !== null} onClick={run}>
        {label}
      </button>
    </Tooltip>
  )

  return (
    <ModalFrame
      title={saved ? t('Edit knowledge point') : t('Add knowledge point')}
      onClose={requestClose}
      busy={busy !== null}
      footer={
        <>
          <Tooltip>
            <button type="button" className={controlButton} onClick={requestClose} disabled={busy !== null}>
              {t('Cancel')}
            </button>
          </Tooltip>
          <Tooltip>
            <button
              type="submit"
              form={formId}
              className={controlPrimaryButton}
              disabled={busy !== null || !form.term.trim()}
            >
              {busy === 'save'
                ? t('Saving...')
                : !saved
                  ? t('Add')
                  : aside?.source === 'latest'
                    ? t('Save my version')
                    : t('Save')}
            </button>
          </Tooltip>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="flex flex-col gap-4">
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">{t('Term')}</span>
          <input
            {...contentLabel(form.term)}
            className={cn(controlField, 'h-9')}
            value={form.term}
            maxLength={MAX_TERM_CHARS}
            autoFocus
            readOnly={busy !== null}
            aria-invalid={error || (termNotice && termNotice.reason !== 'purged') ? true : undefined}
            onChange={(event) => {
              setForm({ ...form, term: event.target.value })
              // A notice about the term applies only to the term that was submitted.
              if (termNotice) setNotice(null)
            }}
          />
        </label>
        {termNotice && (
          <div role="alert" className={noticeBlock}>
            {termNotice.reason === 'purged' ? (
              <p>{t('It has been purged from the trash. You can add it now.')}</p>
            ) : saved ? (
              <p>
                {termNotice.reason === 'term_exists'
                  ? t('You already have a knowledge point “{{term}}”. Use a different term.', {
                      term: termNotice.point.term,
                    })
                  : t(
                      '“{{term}}” is in the trash and still holds this term. Use a different term, or permanently delete it from the trash first.',
                      { term: termNotice.point.term },
                    )}
              </p>
            ) : termNotice.reason === 'term_exists' ? (
              <>
                <p>
                  {t('You already have a knowledge point “{{term}}”; its content stays unchanged.', {
                    term: termNotice.point.term,
                  })}
                </p>
                <div className="min-w-0 max-w-full text-muted-foreground">
                  <p className="text-xs">{t(KNOWLEDGE_KIND_LABELS[termNotice.point.kind])}</p>
                  {termNotice.point.definition && (
                    <p {...contentLabel(termNotice.point.definition)} className="line-clamp-3 whitespace-pre-wrap">
                      <ContentText text={termNotice.point.definition} />
                    </p>
                  )}
                </div>
                {actionButton(t('Open it'), () => openStored(termNotice.point))}
                <p className="text-muted-foreground">{t('You can also use a different term and add it.')}</p>
              </>
            ) : (
              <>
                <p>
                  {t('“{{term}}” is in the trash. Restoring it brings back its definition, kind and answer history.', {
                    term: termNotice.point.term,
                  })}
                </p>
                {actionButton(
                  busy === 'restore' ? t('Restoring...') : t('Restore and open'),
                  () => void restoreAndOpen(termNotice.point),
                )}
                <p className="text-muted-foreground">{t('You can also use a different term and add it.')}</p>
              </>
            )}
          </div>
        )}
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">{t('Kind')}</span>
          <select
            className={cn(controlField, 'h-9')}
            value={form.kind}
            disabled={busy !== null}
            onChange={(event) => {
              setForm({ ...form, kind: event.target.value as KnowledgeKind })
              setKindChosen(true)
            }}
          >
            {KNOWLEDGE_KINDS.map((option) => (
              <option key={option} value={option}>
                {t(KNOWLEDGE_KIND_LABELS[option])}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">{t('Course')}</span>
          <select
            className={cn(controlField, 'h-9')}
            value={courseSelectValue}
            disabled={busy !== null || courses === null || coursesFailed}
            onChange={(event) => setForm({ ...form, courseId: event.target.value || null })}
          >
            <option value="">{t('No course')}</option>
            {courses?.map((course) => (
              <option key={course.id} value={course.id}>
                {course.name}
              </option>
            ))}
            {showRawCourse && form.courseId !== null && <option value={form.courseId}>{form.courseId}</option>}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">{t('Definition (optional)')}</span>
          <textarea
            {...contentLabel(form.definition)}
            ref={definitionRef}
            className={cn(controlField, 'min-h-24 py-2')}
            value={form.definition}
            maxLength={MAX_DEFINITION_CHARS}
            readOnly={busy !== null}
            onChange={(event) => setForm({ ...form, definition: event.target.value })}
          />
        </label>
        {saved && aside && (
          <div role={changedElsewhere ? 'alert' : undefined} className={noticeBlock}>
            {changedElsewhere && (
              <p>
                {t('This knowledge point changed elsewhere. Your input is kept above; the latest content is below.')}
              </p>
            )}
            <p className="font-medium">{aside.source === 'latest' ? t('Latest content') : t('What you just typed')}</p>
            <div className="min-w-0 max-w-full text-muted-foreground">
              {(aside.source === 'latest' || aside.values.term !== saved.term) && (
                <p {...contentLabel(aside.values.term)} className="text-foreground">
                  {aside.values.term}
                </p>
              )}
              <p className="text-xs">{t(KNOWLEDGE_KIND_LABELS[aside.values.kind])}</p>
              <p className="text-xs">
                {t('Course')}: {courseLabel(aside.values.courseId)}
              </p>
              <p {...contentLabel(aside.values.definition)} className="max-h-40 overflow-y-auto whitespace-pre-wrap">
                <ContentText text={aside.values.definition} />
              </p>
            </div>
            {actionButton(t('Use this content'), () => swapAside(aside))}
          </div>
        )}
        {notice?.reason === 'in_trash' && (
          <div role="alert" className={noticeBlock}>
            <p>{t('This knowledge point is in the trash. Your input is kept; restore it to save.')}</p>
            {actionButton(
              busy === 'restore' ? t('Restoring...') : t('Restore and save'),
              () => void restoreAndSave(),
            )}
          </div>
        )}
        {notice?.reason === 'not_found' && (
          <div role="alert" className={noticeBlock}>
            <p>{t('This knowledge point no longer exists. Your input is kept; add it as a new one.')}</p>
            {actionButton(t('Add as new'), () => void submit())}
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
            {explainError(error, t)}
          </p>
        )}
      </form>
    </ModalFrame>
  )
}
