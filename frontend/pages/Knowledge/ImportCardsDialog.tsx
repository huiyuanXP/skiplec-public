import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { ContentText } from '@/components/ContentText'
import { explainError } from '@/lib/providerErrors'
import { Button } from '@/components/ui/button'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { controlField, controlSegmentButton, controlSegmentTrack } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import {
  apiService,
  ApiError,
  type Course,
  type ImportCardRow,
  type ImportPlan,
  type ImportResult,
} from '../../services/api'
import { knowledgeConflictCode, type ImportOnExisting } from '../../services/api/knowledgeApi'
import { describeApiError } from '../../lib/describeApiError'
import { newSubmissionId } from '../../lib/submissionId'

const STATUS_LABELS: Record<ImportCardRow['status'], string> = {
  new: 'New',
  kept: 'Already saved, kept as is',
  trashed: 'In Trash, skipped',
  update: 'Updates existing content',
  restore: 'Restores from Trash and updates',
  duplicate: 'Identical, skipped',
}

const ON_EXISTING_LABELS: Record<ImportOnExisting, string> = {
  keep: 'Keep existing content',
  update: 'Update from file',
}

interface ImportCardsDialogProps {
  onClose: () => void
  /** A confirmed import finished; the list should reload. */
  onImported: () => void
}

/**
 * Previews a CSV or Anki tab-separated card file, then imports it using the courses in the file
 * or one course the user chooses.
 * Points the user already has keep their content unless the user chooses to update them.
 */
export function ImportCardsDialog({ onClose, onImported }: ImportCardsDialogProps): JSX.Element {
  const { t } = useTranslation()
  const [courses, setCourses] = useState<Course[]>([])
  const [coursesLoading, setCoursesLoading] = useState(true)
  const [coursesError, setCoursesError] = useState<string | null>(null)
  const [coursesReload, setCoursesReload] = useState(0)
  const [courseId, setCourseId] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [onExisting, setOnExisting] = useState<ImportOnExisting>('keep')
  // A retry of the same confirmation retrieves the original receipt.
  const [importId, setImportId] = useState(newSubmissionId)
  const onExistingLabelId = useId()
  const [plan, setPlan] = useState<ImportPlan | null>(null)
  const [planChanged, setPlanChanged] = useState(false)
  const planNoticeRef = useRef<HTMLParagraphElement>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [needsCourse, setNeedsCourse] = useState(false)
  const requestRef = useRef(0)
  const mountedRef = useRef(true)
  const committingRef = useRef(false)

  useEffect(() => {
    if (planChanged && plan) planNoticeRef.current?.focus()
  }, [planChanged, plan])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestRef.current += 1
    }
  }, [])

  useEffect(() => {
    let active = true
    setCoursesLoading(true)
    setCoursesError(null)
    apiService
      .listCourses()
      .then((list) => {
        if (!active) return
        setCourses(list)
      })
      .catch((failure) => {
        if (active) setCoursesError(describeApiError(failure, 'import-courses'))
      })
      .finally(() => {
        if (active) setCoursesLoading(false)
      })
    return () => {
      active = false
    }
  }, [coursesReload])

  const resetPreview = () => {
    requestRef.current += 1
    setImportId(newSubmissionId())
    setPlan(null)
    setPlanChanged(false)
    setResult(null)
    setError(null)
    setNeedsCourse(false)
  }

  const chooseCourse = (value: string) => {
    setCourseId(value)
    resetPreview()
  }

  const chooseFile = (next: File | null) => {
    setFile(next)
    resetPreview()
  }

  const courseTarget = () => (courseId ? { courseId } : {})

  const isCourseRequired = (failure: unknown): boolean =>
    failure instanceof ApiError && failure.statusCode === 422 && failure.message === 'Choose a course for this file'

  // A new mode takes its own id: state set in the same event is not visible here yet.
  const preview = async (mode = onExisting, id = importId) => {
    if (!file || busy) return
    const request = ++requestRef.current
    setBusy('preview')
    setError(null)
    setNeedsCourse(false)
    setResult(null)
    try {
      const next = await apiService.importKnowledgeCards({
        ...courseTarget(),
        file,
        commit: false,
        onExisting: mode,
        importId: id,
      })
      if (request !== requestRef.current || !mountedRef.current) return
      setPlan(next.plan)
    } catch (failure) {
      if (request === requestRef.current && mountedRef.current) {
        setPlan(null)
        if (isCourseRequired(failure)) setNeedsCourse(true)
        else setError(describeApiError(failure, 'import-preview'))
      }
    } finally {
      if (request === requestRef.current && mountedRef.current) setBusy(null)
    }
  }

  // Each preview the user asks for takes its own id; a retry of its confirmation reuses it.
  const takePreviewId = () => {
    const id = newSubmissionId()
    setImportId(id)
    setPlanChanged(false)
    return id
  }

  const chooseOnExisting = (mode: ImportOnExisting) => {
    if (mode === onExisting) return
    setOnExisting(mode)
    const id = takePreviewId()
    if (plan) void preview(mode, id)
  }

  const previewAgain = () => {
    const id = takePreviewId()
    void preview(onExisting, id)
  }

  const commit = async () => {
    if (!plan || !file || busy || committingRef.current) return
    committingRef.current = true
    const request = ++requestRef.current
    setBusy('commit')
    setError(null)
    try {
      const next = await apiService.importKnowledgeCards({
        ...courseTarget(), file, commit: true, onExisting, importId, planVersion: plan.plan_version,
      })
      if (request !== requestRef.current || !mountedRef.current) return
      setResult(next)
      onImported()
    } catch (failure) {
      if (request !== requestRef.current || !mountedRef.current) return
      const code = knowledgeConflictCode(failure)
      if (code === 'import_plan_changed') {
        setPlan(null)
        setPlanChanged(true)
        await preview()
      } else if (code === 'import_id_reused') {
        setImportId(newSubmissionId())
        setPlan(null)
        setPlanChanged(false)
        setError(t('This import ID is already in use. Preview the file again.'))
      } else if (isCourseRequired(failure)) {
        setPlan(null)
        setNeedsCourse(true)
      } else {
        setError(describeApiError(failure, 'import-commit'))
      }
    } finally {
      committingRef.current = false
      if (request === requestRef.current && mountedRef.current) setBusy(null)
    }
  }

  const importable = plan ? plan.new_rows + plan.update_rows + plan.restore_rows : 0
  const planCounts = plan
    ? [
        t('Total rows: {{count}}', { count: plan.total_rows }),
        t('New: {{created}}', { created: plan.new_rows }),
        plan.update_rows > 0 && t('Updated: {{updated}}', { updated: plan.update_rows }),
        plan.restore_rows > 0 && t('Restored: {{restored}}', { restored: plan.restore_rows }),
        plan.kept_rows > 0 && t('Kept: {{kept}}', { kept: plan.kept_rows }),
        plan.trashed_rows > 0 && t('In Trash: {{trashed}}', { trashed: plan.trashed_rows }),
        plan.duplicate_rows > 0 && t('Identical: {{duplicates}}', { duplicates: plan.duplicate_rows }),
        plan.error_rows > 0 && t('With errors: {{errors}}', { errors: plan.error_rows }),
      ].filter((label): label is string => Boolean(label))
    : []
  const skipped = result
    ? [
        result.plan.kept_rows > 0 && t('Existing points kept: {{count}}.', { count: result.plan.kept_rows }),
        result.plan.trashed_rows > 0 && t('Left in Trash: {{count}}.', { count: result.plan.trashed_rows }),
        result.plan.duplicate_rows > 0 &&
          t('Identical rows skipped: {{count}}.', { count: result.plan.duplicate_rows }),
        result.plan.error_rows > 0 && t('Rows with errors: {{count}}.', { count: result.plan.error_rows }),
      ].filter((label): label is string => Boolean(label))
    : []
  const showCourseColumn = Boolean(plan?.rows.some((row) => row.course))
  const unknownCourses = plan?.unknown_courses?.slice(0, 5) ?? []

  return (
    <ModalFrame
      title={t('Import cards')}
      onClose={() => {
        if (!busy) onClose()
      }}
      busy={busy !== null}
      className="max-w-3xl"
      footer={
        result ? (
          <Button onClick={onClose}>{t('Done')}</Button>
        ) : (
          <>
            <Button variant="outline" onClick={onClose} disabled={busy !== null}>
              {t('Cancel')}
            </Button>
            <Button variant="outline" onClick={previewAgain} disabled={!file || busy !== null}>
              {busy === 'preview' ? t('Previewing...') : t('Preview')}
            </Button>
            <Button onClick={() => void commit()} disabled={!plan || importable === 0 || busy !== null}>
              {busy === 'commit' ? t('Importing...') : t('Import {{count}} cards', { count: importable })}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {result ? (
          <div role="status" className="flex flex-col gap-2">
            <h4 className="font-medium text-foreground">{t('Import complete')}</h4>
            <p className="text-sm text-foreground/85">
              {t('Imported {{count}} cards: {{created}} created, {{updated}} updated.', {
                count: result.imported,
                created: result.created,
                updated: result.updated,
              })}
            </p>
            {skipped.length > 0 && <p className="text-xs text-muted-foreground">{skipped.join(' ')}</p>}
          </div>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {t('Choose a CSV file. Files exported here restore their kind and course. Anki tab-separated text works too.')}
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5 text-sm text-foreground/85">
                <label className="flex flex-col gap-1.5">
                  <span>{t('Course')}</span>
                  <select
                    {...contentLabel(courses.find((course) => course.id === courseId)?.name)}
                    className={cn(controlField, 'font-sans h-9')}
                    aria-label={t('Course')}
                    value={courseId}
                    disabled={coursesLoading || busy !== null}
                    onChange={(event) => chooseCourse(event.target.value)}
                  >
                    <option value="">{t('Use the courses in the file')}</option>
                    {courses.map((course) => (
                      <option {...contentLabel(course.name)} key={course.id} value={course.id}>
                        {course.name}
                      </option>
                    ))}
                  </select>
                </label>
                {needsCourse && (
                  <p role="alert" className="text-xs text-destructive">
                    {!coursesLoading && !coursesError && courses.length === 0
                      ? t('Create a course before importing cards.')
                      : t('Choose a course for this file')}
                  </p>
                )}
              </div>
              <label className="flex flex-col gap-1.5 text-sm text-foreground/85">
                <span>{t('Card file')}</span>
                <input
                  {...contentLabel(file?.name)}
                  type="file"
                  accept=".csv,.txt,text/csv,text/plain"
                  aria-label={t('Card file')}
                  className="h-9 min-w-0 rounded-lg bg-card px-2 text-sm text-foreground file:mr-2 file:cursor-pointer file:rounded-md file:border-0 file:bg-foreground/[0.08] file:px-2 file:py-1 file:text-xs file:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={busy !== null}
                  onChange={(event) => chooseFile(event.target.files?.[0] ?? null)}
                />
              </label>
            </div>
            <div className="flex flex-col items-start gap-1.5 text-sm text-foreground/85">
              <span id={onExistingLabelId}>{t('When a point already exists')}</span>
              <div
                role="group"
                aria-labelledby={onExistingLabelId}
                className={cn(controlSegmentTrack, 'max-sm:self-stretch')}
              >
                {(Object.keys(ON_EXISTING_LABELS) as ImportOnExisting[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={cn(controlSegmentButton, 'max-sm:flex-1')}
                    aria-pressed={mode === onExisting}
                    disabled={busy !== null}
                    onClick={() => chooseOnExisting(mode)}
                  >
                    {t(ON_EXISTING_LABELS[mode])}
                  </button>
                ))}
              </div>
            </div>
            {coursesError && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-sm text-destructive">
                <span>{explainError(coursesError, t)}</span>
                <button type="button" className="underline" onClick={() => setCoursesReload((value) => value + 1)}>
                  {t('Retry')}
                </button>
              </div>
            )}
            {error && (
              <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {explainError(error, t)}
              </p>
            )}

            {plan && (
              <div className="flex flex-col gap-3">
                <div className="rounded-lg bg-foreground/[0.05] px-3 py-2 text-sm">
                  <p className="flex flex-wrap gap-x-3 text-foreground/85">
                    {planCounts.map((label) => (
                      <span key={label}>{label}</span>
                    ))}
                  </p>
                  {planChanged ? (
                    <p ref={planNoticeRef} tabIndex={-1} role="status" className="mt-tight text-sm text-foreground">
                      {t('Your knowledge points changed after the preview. Check the latest preview below before importing.')}
                    </p>
                  ) : (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t('Review the rows below, then confirm to write them to the course.')}
                    </p>
                  )}
                  {unknownCourses.length > 0 && (
                    <p className="mt-1 text-xs text-destructive">
                      {t("Course not found: new knowledge points have no course, existing ones keep their course: {{names}}", {
                        names: unknownCourses.join(', '),
                      })}
                    </p>
                  )}
                </div>

                {plan.rows.length > 0 && (
                  <div className="overflow-x-auto rounded-lg ring-1 ring-border">
                    <table className="w-full text-sm" aria-label={t('Import preview rows')}>
                      <thead className="border-b border-border text-xs text-muted-foreground">
                        <tr>
                          <th scope="col" className="px-2 py-1.5 text-left font-medium">
                            {t('Line')}
                          </th>
                          <th scope="col" className="px-2 py-1.5 text-left font-medium">
                            {t('Term')}
                          </th>
                          <th scope="col" className="px-2 py-1.5 text-left font-medium">
                            {t('Definition')}
                          </th>
                          {showCourseColumn && (
                            <th scope="col" className="px-2 py-1.5 text-left font-medium max-sm:hidden">
                              {t('Course')}
                            </th>
                          )}
                          <th scope="col" className="px-2 py-1.5 text-left font-medium max-sm:hidden">
                            {t('Tags')}
                          </th>
                          <th scope="col" className="px-2 py-1.5 text-left font-medium">
                            {t('Status')}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/60 [&_td>div]:[content-visibility:auto] [&_td>div]:[contain-intrinsic-height:auto_1.25rem]">
                        {plan.rows.map((row) => (
                          <tr key={`${row.line}-${row.term}`}>
                            <td className="px-2 py-1.5 tabular-nums text-muted-foreground">{row.line}</td>
                            <td
                              {...contentLabel(row.term)}
                              className="px-2 py-1.5 text-foreground [overflow-wrap:anywhere]"
                            >
                              <div>{row.term}</div>
                            </td>
                            <td
                              {...contentLabel(row.definition)}
                              className="px-2 py-1.5 text-foreground/85 [overflow-wrap:anywhere]"
                            >
                              <div><ContentText text={row.definition} /></div>
                            </td>
                            {showCourseColumn && (
                              <td
                                {...contentLabel(row.course)}
                                className="px-2 py-1.5 text-muted-foreground max-sm:hidden"
                              >
                                <div>{row.course || '—'}</div>
                              </td>
                            )}
                            {/* A phone has no room for tags beside the term, definition and outcome. */}
                            <td {...contentLabel(row.tags)} className="px-2 py-1.5 text-muted-foreground max-sm:hidden">
                              <div>{row.tags || '—'}</div>
                            </td>
                            <td className="px-2 py-1.5 text-xs text-foreground/80 sm:whitespace-nowrap">
                              {t(STATUS_LABELS[row.status])}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {plan.errors.length > 0 && (
                  <div className="rounded-lg bg-destructive/10 px-3 py-2">
                    <p className="text-sm font-medium text-destructive">{t('Rows with errors')}</p>
                    <ul
                      className="mt-1 max-h-40 overflow-y-auto text-xs text-destructive"
                      aria-label={t('Rows with errors')}
                    >
                      {plan.errors.map((rowError, index) => (
                        <li key={`${rowError.line}-${index}`}>
                          {t('Line {{line}}: {{message}}', {
                            line: rowError.line,
                            message: explainError(rowError.message, t),
                          })}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </ModalFrame>
  )
}
