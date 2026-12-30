import { useRef, useState, type FormEvent, type RefObject } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Plus, X } from 'lucide-react'
import { DeleteConfirmDialog } from '@/components/DeleteConfirmDialog'
import {
  controlBandButton,
  controlButton,
  controlField,
  controlPrimaryButton,
  controlQuietButton,
  focusRing,
  pageFrame,
  pageTitle,
  rowList,
} from '@/components/ui/controls'
import { EmptyState } from '@/components/ui/EmptyState'
import { OverflowMenu } from '@/components/ui/OverflowMenu'
import { Tooltip } from '@/components/ui/Tooltip'
import { useTrashUndo } from '@/hooks/useTrashUndo'
import { describeApiError } from '@/lib/describeApiError'
import { explainError } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import type { SlotRender } from '../../platform/slots'
import type { Course, CourseCard } from '../../services/api'
import { CourseMapLink, GlobalGraphLink } from './CourseMapLinks'
import { CourseLessonPreview, RecentLesson } from './CourseProgressCard'
import { setCurrentCourseId } from './currentCourse'
import { ProgressNotice } from './progressParts'
import { useCourses, type UseCoursesReturn } from './useCourses'
import { useCourseCards } from './useProgressData'
import { contentLabel } from '@/lib/contentLabel'

function CreateCourseForm({
  onCreate,
  onCancel,
  inputRef,
}: {
  inputRef: RefObject<HTMLInputElement>
  onCreate: (name: string) => Promise<void>
  onCancel?: () => void
}) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (creating) return
    if (!name.trim()) {
      inputRef.current?.focus()
      return
    }
    setCreating(true)
    setError(null)
    try {
      await onCreate(name.trim())
    } catch (caught) {
      setError(describeApiError(caught, 'course-create'))
    } finally {
      setCreating(false)
    }
  }

  return (
    <form
      className="max-w-md text-left"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && !creating) onCancel?.()
      }}
    >
      <div className="flex gap-tight">
        <input
          {...contentLabel(name)}
          ref={inputRef}
          className={cn(controlField, 'h-8 flex-1')}
          value={name}
          autoFocus={!!onCancel}
          disabled={creating}
          maxLength={256}
          placeholder={t('Course name')}
          aria-label={t('Course name')}
          aria-invalid={!!error}
          aria-describedby={error ? 'create-course-error' : undefined}
          onChange={(event) => setName(event.target.value)}
        />
        <Tooltip>
          <button
            type="submit"
            className={onCancel ? controlButton : controlPrimaryButton}
            disabled={creating || (!!onCancel && !name.trim())}
          >
            {onCancel ? t('Add') : t('Create course')}
          </button>
        </Tooltip>
        {onCancel && (
          <Tooltip>
            <button type="button" className={controlQuietButton} disabled={creating} onClick={onCancel}>
              {t('Cancel')}
            </button>
          </Tooltip>
        )}
      </div>
      {error && (
        <p id="create-course-error" role="alert" className="mt-tight text-sm text-destructive [overflow-wrap:anywhere]">
          {explainError(error, t)}
        </p>
      )}
    </form>
  )
}

interface CourseRowProps {
  course: Course
  index: number
  model: UseCoursesReturn
  card?: CourseCard
  renderSlot?: SlotRender
  onOpen: () => void
  onDelete: () => Promise<void>
}

function CourseRow({ course, index, model, card, renderSlot, onOpen, onDelete }: CourseRowProps) {
  const { t, i18n } = useTranslation()
  const [renameDraft, setRenameDraft] = useState<string | null>(null)
  const [editingPrerequisites, setEditingPrerequisites] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { courses, reorderCourses, renameCourse, setPrerequisites } = model
  const { id, name, prerequisite_ids: prerequisites } = course
  const nameOf = (courseId: string) => courses.find((c) => c.id === courseId)?.name ?? courseId
  const available = editingPrerequisites ? courses.filter((c) => c.id !== id && !prerequisites.includes(c.id)) : []

  const run = async (context: string, action: () => Promise<void>) => {
    setError(null)
    try {
      await action()
    } catch (caught) {
      setError(describeApiError(caught, context))
    }
  }

  const move = (delta: -1 | 1) => {
    const ids = courses.map((c) => c.id)
    const target = index + delta
    ;[ids[index], ids[target]] = [ids[target], ids[index]]
    void run('course-reorder', () => reorderCourses(ids))
  }

  const changePrerequisites = (ids: string[]) => run('course-prerequisites', () => setPrerequisites(id, ids))

  const confirmDelete = async () => {
    setDeleting(true)
    await run('course-delete', onDelete)
    setDeleting(false)
    setConfirming(false)
  }

  return (
    <li className="space-y-tight py-row first:pt-0 last:pb-0">
      <div className="flex items-center gap-tight max-sm:flex-wrap">
        {renameDraft !== null ? (
          <input
            {...contentLabel(renameDraft)}
            className={cn(controlField, 'h-8 flex-1')}
            value={renameDraft}
            onChange={(event) => setRenameDraft(event.currentTarget.value)}
            maxLength={256}
            aria-label={t('Rename course')}
            autoFocus
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape') {
                event.currentTarget.value = name
                event.currentTarget.blur()
              }
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
            onBlur={(event) => {
              const next = event.currentTarget.value.trim()
              setRenameDraft(null)
              if (next && next !== name) void run('course-rename', () => renameCourse(id, next))
            }}
          />
        ) : (
          <h2 className="min-w-0 flex-1 font-medium">
            <Tooltip>
              <Link
                {...contentLabel(name)}
                className={cn('hover:underline [overflow-wrap:anywhere]', focusRing)}
                to={`/courses/${encodeURIComponent(id)}`}
              >
                {name}
              </Link>
            </Tooltip>
          </h2>
        )}
        <div className="flex flex-wrap items-center gap-tight max-sm:order-last max-sm:-ml-2 max-sm:basis-full sm:ml-2">
          <Tooltip>
            <button type="button" className={controlQuietButton} onClick={onOpen}>
              {t('Open notes')}
            </button>
          </Tooltip>
          <CourseMapLink course={course} />
          {renderSlot?.('course.action', { t, course })}
        </div>
        <OverflowMenu
          label={`${t('More actions')}: ${name}`}
          items={[
            { id: 'up', label: t('Move up'), disabled: index === 0, onSelect: () => move(-1) },
            { id: 'down', label: t('Move down'), disabled: index === courses.length - 1, onSelect: () => move(1) },
            { id: 'rename', label: t('Rename course'), onSelect: () => setRenameDraft(name) },
            { id: 'prerequisites', label: t('Prerequisites'), onSelect: () => setEditingPrerequisites(true) },
            { id: 'delete', label: t('Delete Course'), danger: true, onSelect: () => setConfirming(true) },
          ]}
        />
      </div>

      {card && <CourseLessonPreview card={card} />}
      {editingPrerequisites ? (
        <div className="flex flex-wrap items-center gap-tight text-sm">
          <span className="text-muted-foreground">{t('Prerequisites')}</span>
          {prerequisites.map((prerequisiteId) => (
            <span key={prerequisiteId} className="inline-flex max-w-full items-center gap-tight pl-2">
              <span {...contentLabel(nameOf(prerequisiteId))} className="truncate">
                {nameOf(prerequisiteId)}
              </span>
              <Tooltip>
                <button
                  type="button"
                  className={controlBandButton}
                  aria-label={`${t('Remove prerequisite')}: ${nameOf(prerequisiteId)}`}
                  onClick={() => void changePrerequisites(prerequisites.filter((p) => p !== prerequisiteId))}
                >
                  <X aria-hidden="true" />
                </button>
              </Tooltip>
            </span>
          ))}
          {available.length > 0 && (
            <select
              className={cn(controlField, 'h-8 w-auto max-w-full')}
              aria-label={`${t('Add prerequisite')}: ${name}`}
              value=""
              onChange={(event) => void changePrerequisites([...prerequisites, event.target.value])}
            >
              <option value="" disabled>
                {t('Add prerequisite')}
              </option>
              {available.map((candidate) => (
                <option {...contentLabel(candidate.name)} key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
            </select>
          )}
          <Tooltip>
            <button type="button" className={controlButton} onClick={() => setEditingPrerequisites(false)}>
              {t('Done')}
            </button>
          </Tooltip>
        </div>
      ) : (
        prerequisites.length > 0 && (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {t('Prerequisites: {{names}}', {
              names: prerequisites.map(nameOf).join(i18n?.language === 'zh' ? '、' : ', '),
            })}
          </p>
        )
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
          {explainError(error, t)}
        </p>
      )}
      {confirming && (
        <DeleteConfirmDialog
          isOpen
          noteTitle={name}
          isDeleting={deleting}
          dialogTitle="Delete Course"
          recovery="trash"
          description="Its notes and folders move to Uncategorized meanwhile."
          onConfirm={() => void confirmDelete()}
          onCancel={() => setConfirming(false)}
        />
      )}
    </li>
  )
}

export function CoursesPage({ renderSlot }: { renderSlot?: SlotRender }): JSX.Element {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const model = useCourses()
  const { courses, loading, loadError, refresh, createCourse, deleteCourse } = model
  const progress = useCourseCards()
  const notifyMovedToTrash = useTrashUndo(() => {
    progress.reload()
    return refresh()
  })
  const [adding, setAdding] = useState(false)
  const addButton = useRef<HTMLButtonElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const cards = new Map(progress.data?.map((card) => [card.id, card]))

  const closeForm = () => {
    setAdding(false)
    addButton.current?.focus()
  }

  const create = async (name: string) => {
    await createCourse(name)
    closeForm()
    progress.reload()
  }

  const openCourse = (courseId: string | null) => {
    setCurrentCourseId(courseId)
    navigate('/html-notes')
  }

  if (loading && courses.length === 0) {
    return (
      <div className={pageFrame}>
        <h1 className={pageTitle}>{t('Courses')}</h1>
        <p className="text-sm text-muted-foreground">{t('Loading courses...')}</p>
      </div>
    )
  }

  return (
    <div className={pageFrame}>
      <header className="flex flex-wrap items-center justify-between gap-row">
        <h1 className={pageTitle}>{t('Courses')}</h1>
        {courses.length > 0 && (
          <div className="flex items-center gap-tight">
            <Tooltip>
              <button
                type="button"
                ref={addButton}
                className={controlButton}
                aria-expanded={adding}
                onClick={() => (adding ? nameInput.current?.focus() : setAdding(true))}
              >
                <Plus aria-hidden="true" />
                {t('Add course')}
              </button>
            </Tooltip>
            <GlobalGraphLink />
          </div>
        )}
      </header>
      {courses.length > 0 && adding && <CreateCourseForm inputRef={nameInput} onCreate={create} onCancel={closeForm} />}

      {loadError && (
        <div role="alert" className="flex items-center justify-between gap-row text-sm text-destructive">
          <span className="[overflow-wrap:anywhere]">{explainError(loadError, t)}</span>
          <Tooltip>
            <button type="button" className={controlButton} onClick={() => void refresh()}>
              {t('Retry')}
            </button>
          </Tooltip>
        </div>
      )}

      {progress.error && (
        <div className="space-y-tight">
          <h2 className="text-sm font-medium">{t('Course progress')}</h2>
          <ProgressNotice
            loading={progress.loading}
            error={progress.error}
            notFound={false}
            notFoundText=""
            onRetry={progress.reload}
          />
        </div>
      )}

      {courses.length > 0 ? (
        <>
          <RecentLesson courses={courses} cards={cards} />
          <ul className={rowList} aria-label={t('Courses')}>
            {courses.map((course, index) => (
              <CourseRow
                key={course.id}
                course={course}
                index={index}
                model={model}
                card={cards.get(course.id)}
                renderSlot={renderSlot}
                onOpen={() => openCourse(course.id)}
                onDelete={async () => {
                  await deleteCourse(course.id)
                  notifyMovedToTrash('course', course.id, t('Course moved to Trash. You can restore it for 7 days.'))
                }}
              />
            ))}
          </ul>
        </>
      ) : (
        !loadError && (
          <EmptyState
            title={t('Start with one course')}
            action={<CreateCourseForm inputRef={nameInput} onCreate={create} />}
          >
            {t('A university class, a book or an online course. Keep the related notes together.')}
          </EmptyState>
        )
      )}

      <Tooltip>
        <button type="button" className={cn(controlQuietButton, '-ml-2 self-start')} onClick={() => openCourse(null)}>
          {t('Uncategorized notes')}
        </button>
      </Tooltip>
    </div>
  )
}
