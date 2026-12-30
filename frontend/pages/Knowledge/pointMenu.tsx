import { BookOpen, Download, Merge, Pencil, Tag, Trash2, Waypoints } from 'lucide-react'
import { KNOWLEDGE_KINDS, KNOWLEDGE_KIND_LABELS } from '../../components/KnowledgePointFormDialog'
import type { MenuEntry } from '@/components/ui/Menu'
import type { KnowledgeKind, KnowledgePointListItem } from '../../services/api/knowledgeApi'
import type { SelectableRow } from './useSelection'

export type Translate = (key: string, options?: Record<string, unknown>) => string

export interface CourseOption {
  id: string
  name: string
}

export interface PointMenuActions {
  onEdit: (point: KnowledgePointListItem) => void
  onChangeKind: (rows: readonly SelectableRow[], kind: KnowledgeKind) => void
  onChangeCourse: (rows: readonly SelectableRow[], courseId: string | null) => void
  onRelations: (point: KnowledgePointListItem) => void
  onMerge: (point: KnowledgePointListItem) => void
  onExport: (rows: readonly SelectableRow[]) => void
  onDelete: (rows: readonly SelectableRow[]) => void
}

const MAX_LISTED_TERMS = 5

/** Up to five terms, then a translated count of the rest. */
export function formatTerms(t: Translate, terms: readonly string[]): string {
  if (terms.length <= MAX_LISTED_TERMS) return terms.join(', ')
  return t('{{terms}} and {{count}} more', {
    terms: terms.slice(0, MAX_LISTED_TERMS).join(', '),
    count: terms.length - MAX_LISTED_TERMS,
  })
}

/** The locale message for ids that failed a batch action, empty when none did. */
export function describeMissing(t: Translate, key: string, terms: readonly string[]): string {
  if (terms.length === 0) return ''
  return t(key, { terms: formatTerms(t, terms) })
}

export function kindMenuEntries(
  t: Translate,
  rows: readonly SelectableRow[],
  current: KnowledgeKind | undefined,
  actions: PointMenuActions,
  disabled: boolean,
): MenuEntry[] {
  return KNOWLEDGE_KINDS.map((kind) => ({
    id: `kind-${kind}`,
    label: t(KNOWLEDGE_KIND_LABELS[kind]),
    ...(current === undefined ? {} : { checked: current === kind }),
    disabled,
    onSelect: () => actions.onChangeKind(rows, kind),
  }))
}

export function courseMenuEntries(
  t: Translate,
  rows: readonly SelectableRow[],
  current: string | null | undefined,
  courses: readonly CourseOption[],
  actions: PointMenuActions,
  disabled: boolean,
): MenuEntry[] {
  const entries: MenuEntry[] = [
    {
      id: 'course-none',
      label: t('No course'),
      ...(current === undefined ? {} : { checked: current === null }),
      disabled,
      onSelect: () => actions.onChangeCourse(rows, null),
    },
  ]
  for (const course of courses) {
    entries.push({
      id: `course-${course.id}`,
      label: course.name,
      userContent: true,
      ...(current === undefined ? {} : { checked: current === course.id }),
      disabled,
      onSelect: () => actions.onChangeCourse(rows, course.id),
    })
  }
  return entries
}

/** The actions of one row, including its edit, relations and merge entries. */
export function singlePointMenu(
  t: Translate,
  point: KnowledgePointListItem,
  courses: readonly CourseOption[],
  actions: PointMenuActions,
  disabled: boolean,
): MenuEntry[] {
  const row = { id: point.id, term: point.term }
  return [
    { id: 'edit', label: t('Edit'), icon: <Pencil aria-hidden="true" />, disabled, onSelect: () => actions.onEdit(point) },
    {
      id: 'change-kind',
      kind: 'submenu',
      label: t('Change kind'),
      icon: <Tag aria-hidden="true" />,
      disabled,
      entries: kindMenuEntries(t, [row], point.kind, actions, disabled),
    },
    {
      id: 'move-course',
      kind: 'submenu',
      label: t('Move to course'),
      icon: <BookOpen aria-hidden="true" />,
      disabled,
      entries: courseMenuEntries(t, [row], point.course_id, courses, actions, disabled),
    },
    {
      id: 'relations',
      label: t('Relations'),
      icon: <Waypoints aria-hidden="true" />,
      disabled,
      onSelect: () => actions.onRelations(point),
    },
    {
      id: 'merge',
      label: t('Merge into another point'),
      icon: <Merge aria-hidden="true" />,
      disabled,
      onSelect: () => actions.onMerge(point),
    },
    { id: 'export', label: t('Export'), icon: <Download aria-hidden="true" />, disabled, onSelect: () => actions.onExport([row]) },
    { kind: 'separator', id: 'delete-separator' },
    {
      id: 'delete',
      label: t('Delete'),
      icon: <Trash2 aria-hidden="true" />,
      danger: true,
      disabled,
      onSelect: () => actions.onDelete([row]),
    },
  ]
}

/** The actions that apply to the whole selection, shared by the selection bar and menus. */
export function selectionMenu(
  t: Translate,
  rows: readonly SelectableRow[],
  courses: readonly CourseOption[],
  actions: PointMenuActions,
  disabled: boolean,
): MenuEntry[] {
  return [
    { kind: 'heading', id: 'selection-heading', label: t('{{count}} selected', { count: rows.length }) },
    {
      id: 'change-kind',
      kind: 'submenu',
      label: t('Change kind'),
      icon: <Tag aria-hidden="true" />,
      disabled,
      entries: kindMenuEntries(t, rows, undefined, actions, disabled),
    },
    {
      id: 'move-course',
      kind: 'submenu',
      label: t('Move to course'),
      icon: <BookOpen aria-hidden="true" />,
      disabled,
      entries: courseMenuEntries(t, rows, undefined, courses, actions, disabled),
    },
    { id: 'export', label: t('Export'), icon: <Download aria-hidden="true" />, disabled, onSelect: () => actions.onExport(rows) },
    { kind: 'separator', id: 'delete-separator' },
    {
      id: 'delete',
      label: t('Delete'),
      icon: <Trash2 aria-hidden="true" />,
      danger: true,
      disabled,
      onSelect: () => actions.onDelete(rows),
    },
  ]
}
