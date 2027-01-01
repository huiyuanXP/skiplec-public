import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setTestLanguage } from '@/test/localeI18n'
import type { Course } from '../services/api'
import { ApiError } from '../services/api/client'
import type { KnowledgePoint, PointConflict } from '../services/api/knowledgeApi'
import { KnowledgePointFormDialog } from './KnowledgePointFormDialog'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api } = vi.hoisted(() => ({
  api: {
    createKnowledgePoint: vi.fn(),
    updateKnowledgePoint: vi.fn(),
    getKnowledgePoint: vi.fn(),
    restoreTrashItem: vi.fn(),
    listCourses: vi.fn(),
  },
}))
vi.mock('../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/api')>()),
  apiService: api,
}))
vi.mock('../lib/errors', () => ({
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

const onChanged = vi.fn()
const onClose = vi.fn()
const onSaved = vi.fn()

const COURSES: Course[] = [
  {
    id: 'c1',
    name: 'Operating systems',
    sort_order: 0,
    prerequisite_ids: [],
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'c2',
    name: 'Databases',
    sort_order: 1,
    prerequisite_ids: [],
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
]

function stored(overrides: Partial<KnowledgePoint> = {}): KnowledgePoint {
  return {
    id: 'p1',
    term: 'TLB',
    kind: 'memory',
    definition: 'Caches translations',
    course_id: null,
    version: 'v1',
    source_task_id: null,
    mastery: 40,
    mastery_level: 'low',
    mastery_source: 'computed',
    needs_attention: true,
    review_step: 0,
    next_review_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  }
}

function detail(overrides: Partial<KnowledgePoint> = {}) {
  return {
    ...stored(overrides),
    answers: [],
    answers_truncated: false,
    explanation: null,
    explanation_unavailable: false,
    explaining: false,
  }
}

const MESSAGES: Record<PointConflict['reason'], string> = {
  term_exists: 'You already have a knowledge point with this term; it was left unchanged',
  term_in_trash: 'A knowledge point in the trash holds this term; restore it or choose another term',
  version_changed: 'This knowledge point changed since it was loaded',
  in_trash: 'This knowledge point is in the trash',
}

function conflict(reason: PointConflict['reason'], point = stored()): ApiError {
  const detail = { message: MESSAGES[reason], reason, point }
  return new ApiError(detail.message, 409, 'Conflict', detail)
}

const notFound = () => new ApiError('Not found', 404, 'Not Found')

function open(props: { point?: KnowledgePoint; initialTerm?: string; sourceTaskId?: string } = {}) {
  return render(
    <KnowledgePointFormDialog {...props} onChanged={onChanged} onSaved={onSaved} onClose={onClose} />,
  )
}

const term = () => screen.getByLabelText('Term')
const kind = () => screen.getByLabelText('Kind')
const course = () => screen.getByLabelText('Course')
const definition = () => screen.getByLabelText('Definition (optional)')
const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => userEvent.click(button(name))

function dialogForm(): HTMLFormElement {
  const form = screen.getByRole('dialog').querySelector('form')
  if (!(form instanceof HTMLFormElement)) throw new Error('The dialog has no form')
  return form
}

async function retype(field: HTMLElement, value: string) {
  await userEvent.clear(field)
  await userEvent.type(field, value)
}

function useCourses(list: Course[] = COURSES) {
  api.listCourses.mockResolvedValue(list)
}

async function waitForCourses() {
  await waitFor(() => expect(course()).toBeEnabled())
}

/** A new point whose term is refused, with a definition already typed. */
async function addRefused(reason: 'term_exists' | 'term_in_trash', point = stored()) {
  api.createKnowledgePoint.mockRejectedValueOnce(conflict(reason, point))
  open({ initialTerm: 'tlb' })
  await userEvent.type(definition(), 'My wording')
  await click('Add')
  return screen.findByRole('alert')
}

beforeEach(() => {
  vi.clearAllMocks()
  // Drops queued answers a test did not consume.
  for (const mock of Object.values(api)) mock.mockReset()
  api.listCourses.mockResolvedValue([])
})

describe('dialog layout', () => {
  it('puts the actions in a fixed footer and links the submit button to the form', async () => {
    useCourses()
    open({ initialTerm: 'TLB' })
    await waitForCourses()

    const form = dialogForm()
    expect(form).not.toBeNull()
    expect(form.closest('.overflow-y-auto')).not.toBeNull()

    const submit = button('Add')
    const cancel = button('Cancel')
    expect(submit).toHaveAttribute('form', form.id)
    expect(form.contains(submit)).toBe(false)
    expect(form.contains(cancel)).toBe(false)
  })

  it('keeps the actions outside the scrolling body when a conflict notice is long', async () => {
    const latest = stored({ definition: 'Long content. '.repeat(200), version: 'v2' })
    api.updateKnowledgePoint.mockRejectedValueOnce(conflict('version_changed', latest))
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')

    const alert = await screen.findByRole('alert')
    const form = dialogForm()
    expect(form.contains(alert)).toBe(true)
    expect(form.closest('.overflow-y-auto')).not.toBeNull()
    expect(form.contains(button('Save my version'))).toBe(false)
    expect(form.contains(button('Cancel'))).toBe(false)
  })
})

describe('course selection', () => {
  it('lists No course first, then the courses', async () => {
    api.listCourses.mockResolvedValue(COURSES)
    open()
    await waitFor(() => expect(course()).toBeEnabled())

    const options = within(course()).getAllByRole('option').map((option) => option.textContent)
    expect(options).toEqual(['No course', 'Operating systems', 'Databases'])
    expect(course()).toHaveValue('')
  })

  it('sends no course_id when creating a point with No course', async () => {
    api.createKnowledgePoint.mockResolvedValue(stored())
    useCourses()
    open({ initialTerm: 'TLB' })
    await waitForCourses()
    await click('Add')

    expect(api.createKnowledgePoint.mock.calls[0][0]).not.toHaveProperty('course_id')
  })

  it('records the source note of a new point', async () => {
    open({ initialTerm: 'TLB', sourceTaskId: 'note-1' })
    await click('Add')
    expect(api.createKnowledgePoint).toHaveBeenCalledWith(expect.objectContaining({ source_task_id: 'note-1' }))
  })

  it('sends the chosen course_id when creating a point', async () => {
    api.createKnowledgePoint.mockResolvedValue(stored())
    useCourses()
    open({ initialTerm: 'TLB' })
    await waitForCourses()
    await userEvent.selectOptions(course(), 'c2')
    await click('Add')

    expect(api.createKnowledgePoint).toHaveBeenCalledWith(expect.objectContaining({ course_id: 'c2' }))
  })

  it('sends course_id when moving a stored point to another course', async () => {
    api.updateKnowledgePoint.mockResolvedValue(stored({ change_id: 'ch1' }))
    useCourses()
    open({ point: stored({ course_id: 'c1' }) })
    await waitForCourses()
    expect(course()).toHaveValue('c1')

    await userEvent.selectOptions(course(), 'c2')
    await click('Save')

    expect(api.updateKnowledgePoint).toHaveBeenCalledWith('p1', { base_version: 'v1', course_id: 'c2' })
  })

  it('sends course_id null when removing a stored point from its course', async () => {
    api.updateKnowledgePoint.mockResolvedValue(stored({ course_id: null, change_id: 'ch1' }))
    useCourses()
    open({ point: stored({ course_id: 'c1' }) })
    await waitForCourses()

    await userEvent.selectOptions(course(), '')
    await click('Save')

    expect(api.updateKnowledgePoint).toHaveBeenCalledWith('p1', { base_version: 'v1', course_id: null })
  })

  it('shows the current course and keeps other fields editable when the course list fails', async () => {
    api.listCourses.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    api.updateKnowledgePoint.mockResolvedValue(stored({ change_id: 'ch1' }))
    open({ point: stored({ course_id: 'c1' }) })
    await act(async () => {
      await Promise.resolve()
    })

    expect(course()).toBeDisabled()
    expect(course()).toHaveValue('c1')
    expect(within(course()).getByRole('option', { name: 'c1' })).toBeInTheDocument()
    await retype(definition(), 'My edit')
    await click('Save')

    expect(api.updateKnowledgePoint).toHaveBeenCalledWith('p1', { base_version: 'v1', definition: 'My edit' })
  })

  it('shows a deleted course as No course and sends no course_id unless the user picks one', async () => {
    api.updateKnowledgePoint.mockResolvedValue(stored({ change_id: 'ch1' }))
    useCourses()
    open({ point: stored({ course_id: 'gone' }) })
    await waitForCourses()

    expect(course()).toHaveValue('')
    expect(within(course()).queryByRole('option', { name: 'gone' })).not.toBeInTheDocument()
    await retype(definition(), 'My edit')
    await click('Save')

    expect(api.updateKnowledgePoint.mock.calls[0][1]).not.toHaveProperty('course_id')
  })

  it('shows the course name in the comparison block', async () => {
    const latest = stored({ course_id: 'c2', definition: 'Edited elsewhere', version: 'v2' })
    api.updateKnowledgePoint.mockRejectedValueOnce(conflict('version_changed', latest))
    useCourses()
    open({ point: stored({ course_id: 'c1' }) })
    await waitForCourses()
    await retype(definition(), 'My edit')
    await click('Save')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Course: Databases')
    expect(alert).toHaveTextContent('Edited elsewhere')
  })
})

describe('creating a point whose term is held', () => {
  it('shows the existing point, keeps the input and drops the notice once the term changes', async () => {
    const alert = await addRefused('term_exists')

    expect(alert).toHaveTextContent('You already have a knowledge point “TLB”; its content stays unchanged.')
    expect(alert).toHaveTextContent('Memory')
    expect(screen.getByText('Caches translations')).toHaveClass('line-clamp-3')
    expect(alert).toHaveTextContent('You can also use a different term and add it.')
    expect(button('Open it')).toBeEnabled()
    expect(term()).toHaveValue('tlb')
    expect(definition()).toHaveValue('My wording')
    expect(onChanged).not.toHaveBeenCalled()

    await userEvent.type(term(), ' cache')

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('opens the existing point and swaps its content with what was typed, keeping both', async () => {
    await addRefused('term_exists')
    await click('Open it')

    expect(screen.getByRole('dialog', { name: 'Edit knowledge point' })).toBeInTheDocument()
    expect(term()).toHaveValue('TLB')
    expect(kind()).toHaveValue('memory')
    expect(definition()).toHaveValue('Caches translations')
    expect(definition()).toHaveFocus()
    expect(screen.getByText('What you just typed')).toBeInTheDocument()
    expect(screen.getByText('My wording')).toBeInTheDocument()
    expect(button('Save')).toBeEnabled()

    await click('Use this content')

    // The kind was left alone, so the stored one stays.
    expect(kind()).toHaveValue('memory')
    expect(definition()).toHaveValue('My wording')
    expect(screen.getByText('Latest content')).toBeInTheDocument()
    expect(screen.getByText('Caches translations')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await click('Use this content')
    expect(definition()).toHaveValue('Caches translations')
    await click('Use this content')

    api.updateKnowledgePoint.mockResolvedValue(stored())
    await click('Save my version')

    expect(api.updateKnowledgePoint).toHaveBeenCalledWith('p1', { base_version: 'v1', definition: 'My wording' })
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('keeps a kind the user chose, and closes without a request when nothing was edited', async () => {
    api.createKnowledgePoint.mockRejectedValueOnce(conflict('term_exists'))
    open({ initialTerm: 'TLB' })
    await userEvent.selectOptions(kind(), 'design')
    await click('Add')
    await click('Open it')

    expect(screen.getByText('What you just typed').parentElement).toHaveTextContent('Design')
    await click('Save')

    expect(api.updateKnowledgePoint).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('shows no extra block when the user typed only the term', async () => {
    api.createKnowledgePoint.mockRejectedValueOnce(conflict('term_exists'))
    open({ initialTerm: 'TLB' })
    await click('Add')
    await click('Open it')

    expect(screen.queryByText('What you just typed')).not.toBeInTheDocument()
  })
})

describe('creating a point whose term is in the trash', () => {
  it('restores the point and opens it', async () => {
    const alert = await addRefused('term_in_trash')
    expect(alert).toHaveTextContent(
      '“TLB” is in the trash. Restoring it brings back its definition, kind and answer history.',
    )
    api.restoreTrashItem.mockResolvedValue({ success: true })
    api.getKnowledgePoint.mockResolvedValue({ ...stored(), answers: [] })

    await click('Restore and open')

    await waitFor(() => expect(definition()).toHaveValue('Caches translations'))
    expect(api.restoreTrashItem).toHaveBeenCalledWith('knowledge_point', 'p1')
    expect(api.getKnowledgePoint).toHaveBeenCalledWith('p1')
    expect(screen.getByRole('dialog', { name: 'Edit knowledge point' })).toBeInTheDocument()
    expect(definition()).toHaveFocus()
    expect(screen.getByText('My wording')).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('opens the point when the restore fails because it is already restored', async () => {
    await addRefused('term_in_trash')
    api.restoreTrashItem.mockRejectedValue(notFound())
    api.getKnowledgePoint.mockResolvedValue({ ...stored(), answers: [] })

    await click('Restore and open')

    await waitFor(() => expect(definition()).toHaveValue('Caches translations'))
    expect(onChanged).toHaveBeenCalledOnce()
  })

  it('says a purged point can now be added', async () => {
    await addRefused('term_in_trash')
    api.restoreTrashItem.mockRejectedValue(notFound())
    api.getKnowledgePoint.mockRejectedValue(notFound())

    await click('Restore and open')

    expect(await screen.findByText('It has been purged from the trash. You can add it now.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Restore and open' })).not.toBeInTheDocument()
    expect(definition()).toHaveValue('My wording')
    expect(onChanged).not.toHaveBeenCalled()

    api.createKnowledgePoint.mockResolvedValue(stored())
    await click('Add')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('shows any other failure and lets the user retry the restore', async () => {
    await addRefused('term_in_trash')
    api.restoreTrashItem.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    api.getKnowledgePoint.mockRejectedValueOnce(notFound())

    await click('Restore and open')

    expect(await screen.findByText(/Failed to fetch/)).toBeInTheDocument()
    expect(button('Restore and open')).toBeEnabled()
    expect(definition()).toHaveValue('My wording')

    api.restoreTrashItem.mockResolvedValue({ success: true })
    api.getKnowledgePoint.mockResolvedValue({ ...stored(), answers: [] })
    await click('Restore and open')

    await waitFor(() => expect(definition()).toHaveValue('Caches translations'))
  })
})

describe('editing a stored point', () => {
  it('sends only the changed fields with the version it started from', async () => {
    api.updateKnowledgePoint.mockResolvedValue(stored({ change_id: 'ch1' }))
    open({ point: stored() })

    await userEvent.selectOptions(kind(), 'concept')
    await click('Save')

    expect(api.updateKnowledgePoint).toHaveBeenCalledWith('p1', { base_version: 'v1', kind: 'concept' })
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('closes without a request when the content is the stored one', async () => {
    open({ point: stored() })

    await userEvent.type(definition(), '  ')
    await click('Save')

    expect(api.updateKnowledgePoint).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('merges a change made elsewhere, shows the latest content and saves over it on request', async () => {
    const latest = stored({ kind: 'design', definition: 'Edited elsewhere', version: 'v2' })
    api.updateKnowledgePoint.mockRejectedValueOnce(conflict('version_changed', latest))
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'This knowledge point changed elsewhere. Your input is kept above; the latest content is below.',
    )
    expect(alert).toHaveTextContent('TLB')
    expect(alert).toHaveTextContent('Design')
    expect(alert).toHaveTextContent('Edited elsewhere')
    expect(definition()).toHaveValue('My edit')
    // The kind was untouched, so it follows the latest content.
    expect(kind()).toHaveValue('design')

    await click('Use this content')
    expect(definition()).toHaveValue('Edited elsewhere')
    expect(screen.getByText('What you just typed')).toBeInTheDocument()
    expect(screen.getByText('My edit')).toBeInTheDocument()
    expect(button('Save')).toBeInTheDocument()
    await click('Use this content')
    expect(definition()).toHaveValue('My edit')

    const newer = stored({ term: 'Translation buffer', kind: 'design', definition: 'Edited again', version: 'v3' })
    api.updateKnowledgePoint.mockRejectedValueOnce(conflict('version_changed', newer))
    await click('Save my version')

    expect(api.updateKnowledgePoint).toHaveBeenLastCalledWith('p1', { base_version: 'v2', definition: 'My edit' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Edited again')
    expect(term()).toHaveValue('Translation buffer')
    expect(definition()).toHaveValue('My edit')

    api.updateKnowledgePoint.mockResolvedValueOnce(newer)
    await click('Save my version')

    expect(api.updateKnowledgePoint).toHaveBeenLastCalledWith('p1', { base_version: 'v3', definition: 'My edit' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it.each([
    ['term_exists', 'You already have a knowledge point “Page table”. Use a different term.'],
    [
      'term_in_trash',
      '“Page table” is in the trash and still holds this term. Use a different term, or permanently delete it from the trash first.',
    ],
  ] as const)('explains a rename refused with %s until the term changes', async (reason, message) => {
    api.updateKnowledgePoint.mockRejectedValueOnce(conflict(reason, stored({ id: 'p2', term: 'Page table' })))
    open({ point: stored() })
    await retype(term(), 'Page table')
    await click('Save')

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByRole('button', { name: 'Open it' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Restore and open' })).not.toBeInTheDocument()
    expect(term()).toHaveValue('Page table')

    await userEvent.type(term(), ' walk')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('editing a point that is in the trash', () => {
  it('keeps the input, restores the point and saves the edited fields on the latest version', async () => {
    api.updateKnowledgePoint
      .mockRejectedValueOnce(conflict('in_trash'))
      .mockResolvedValueOnce(stored({ definition: 'My edit', course_id: 'c2', change_id: 'ch9' }))
    api.restoreTrashItem.mockResolvedValue({ success: true })
    api.getKnowledgePoint.mockResolvedValue(detail({ version: 'v-latest', course_id: 'c1' }))
    useCourses()
    open({ point: stored({ course_id: 'c1' }) })
    await waitForCourses()
    await retype(definition(), 'My edit')
    await userEvent.selectOptions(course(), 'c2')
    await click('Save')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('This knowledge point is in the trash. Your input is kept; restore it to save.')
    expect(term()).toHaveValue('TLB')
    expect(definition()).toHaveValue('My edit')
    expect(course()).toHaveValue('c2')

    await click('Restore and save')

    await waitFor(() =>
      expect(api.updateKnowledgePoint).toHaveBeenLastCalledWith('p1', {
        base_version: 'v-latest',
        definition: 'My edit',
        course_id: 'c2',
      }),
    )
    expect(api.restoreTrashItem).toHaveBeenCalledWith('knowledge_point', 'p1')
    expect(api.getKnowledgePoint).toHaveBeenCalledWith('p1')
    expect(onSaved).toHaveBeenCalledWith({ term: 'TLB', change_id: 'ch9' })
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('continues when the point was restored elsewhere', async () => {
    api.updateKnowledgePoint
      .mockRejectedValueOnce(conflict('in_trash'))
      .mockResolvedValueOnce(stored({ definition: 'My edit', change_id: 'ch1' }))
    api.restoreTrashItem.mockRejectedValue(notFound())
    api.getKnowledgePoint.mockResolvedValue(detail({ version: 'v-latest' }))
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')
    await screen.findByRole('alert')

    await click('Restore and save')

    await waitFor(() =>
      expect(api.updateKnowledgePoint).toHaveBeenLastCalledWith('p1', {
        base_version: 'v-latest',
        definition: 'My edit',
      }),
    )
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('keeps the input when restoring fails and lets the user retry', async () => {
    api.updateKnowledgePoint
      .mockRejectedValueOnce(conflict('in_trash'))
      .mockResolvedValueOnce(stored({ definition: 'My edit', change_id: 'ch1' }))
    api.restoreTrashItem.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({ success: true })
    api.getKnowledgePoint.mockRejectedValueOnce(notFound()).mockResolvedValueOnce(detail({ version: 'v-latest' }))
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')
    await screen.findByRole('alert')

    await click('Restore and save')

    expect(await screen.findByText(/Failed to fetch/)).toBeInTheDocument()
    expect(definition()).toHaveValue('My edit')
    expect(button('Restore and save')).toBeEnabled()
    await click('Restore and save')

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onChanged).toHaveBeenCalledOnce()
  })
})

describe('editing a point that no longer exists', () => {
  it('keeps the input and adds it as new with a new submission_id', async () => {
    api.updateKnowledgePoint.mockRejectedValueOnce(notFound())
    api.createKnowledgePoint.mockResolvedValue(stored())
    useCourses()
    open({ point: stored({ course_id: 'c1' }) })
    await waitForCourses()
    await retype(definition(), 'My edit')
    await userEvent.selectOptions(course(), 'c2')
    await click('Save')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'This knowledge point no longer exists. Your input is kept; add it as a new one.',
    )
    expect(term()).toHaveValue('TLB')
    expect(definition()).toHaveValue('My edit')
    expect(course()).toHaveValue('c2')

    await click('Add as new')

    await waitFor(() => expect(api.createKnowledgePoint).toHaveBeenCalledOnce())
    const draft = api.createKnowledgePoint.mock.calls[0][0]
    expect(draft).toMatchObject({ term: 'TLB', kind: 'memory', definition: 'My edit', course_id: 'c2' })
    expect(draft.submission_id).toEqual(expect.any(String))
    expect(onSaved).not.toHaveBeenCalled()
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('reuses the new submission_id when adding as new fails and is retried', async () => {
    api.updateKnowledgePoint.mockRejectedValueOnce(notFound())
    api.createKnowledgePoint.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(stored())
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')
    await screen.findByRole('alert')

    await click('Add as new')

    expect(await screen.findByText(/Failed to fetch/)).toBeInTheDocument()
    expect(definition()).toHaveValue('My edit')
    await click('Add')

    await waitFor(() => expect(api.createKnowledgePoint).toHaveBeenCalledTimes(2))
    const ids = api.createKnowledgePoint.mock.calls.map(([draft]) => draft.submission_id)
    expect(ids[0]).toBeTruthy()
    expect(ids[1]).toBe(ids[0])
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })
})

describe('closing after a conflict', () => {
  it('reports the change once when cancelling after another tab changed the point', async () => {
    api.updateKnowledgePoint
      .mockRejectedValueOnce(conflict('version_changed', stored({ version: 'v2', definition: 'Edited elsewhere' })))
      .mockRejectedValueOnce(conflict('version_changed', stored({ version: 'v3', definition: 'Edited again' })))
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')
    await screen.findByRole('alert')

    await click('Save my version')
    await waitFor(() => expect(api.updateKnowledgePoint).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(button('Cancel')).toBeEnabled())
    await click('Cancel')

    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('reports the change once when cancelling after the point was trashed', async () => {
    api.updateKnowledgePoint.mockRejectedValueOnce(conflict('in_trash'))
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')
    await screen.findByRole('alert')

    await click('Cancel')

    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('reports the change once when cancelling after the point disappeared', async () => {
    api.updateKnowledgePoint.mockRejectedValueOnce(notFound())
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')
    await screen.findByRole('alert')

    await click('Cancel')

    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('reports the change once when a conflict is followed by a successful save', async () => {
    api.updateKnowledgePoint
      .mockRejectedValueOnce(conflict('version_changed', stored({ version: 'v2', definition: 'Edited elsewhere' })))
      .mockResolvedValueOnce(stored({ version: 'v3', definition: 'My edit', change_id: 'ch2' }))
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')
    await screen.findByRole('alert')

    await click('Save my version')

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onSaved).toHaveBeenCalledWith({ term: 'TLB', change_id: 'ch2' })
  })

  it('does not report anything when cancelling without a conflict', async () => {
    open({ point: stored() })
    await click('Cancel')

    expect(onChanged).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })
})

describe('onSaved', () => {
  it('passes the saved term and change id after an edit', async () => {
    api.updateKnowledgePoint.mockResolvedValue(stored({ term: 'TLB cache', change_id: 'ch1' }))
    open({ point: stored() })
    await retype(term(), 'TLB cache')
    await click('Save')

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ term: 'TLB cache', change_id: 'ch1' }))
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('passes null when the server reports no change record', async () => {
    api.updateKnowledgePoint.mockResolvedValue(stored({ change_id: null }))
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ term: 'TLB', change_id: null }))
  })

  it('works when the dialog has no onSaved callback', async () => {
    api.updateKnowledgePoint.mockResolvedValue(stored({ change_id: 'ch1' }))
    render(<KnowledgePointFormDialog point={stored()} onChanged={onChanged} onClose={onClose} />)
    await retype(definition(), 'My edit')
    await click('Save')

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onChanged).toHaveBeenCalledOnce()
  })

  it('is not called when creating a point', async () => {
    api.createKnowledgePoint.mockResolvedValue(stored())
    open({ initialTerm: 'TLB' })
    await click('Add')

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onSaved).not.toHaveBeenCalled()
  })
})

describe('save requests', () => {
  it('sends one request when save is submitted twice while in flight', async () => {
    let resolveUpdate!: (value: KnowledgePoint & { change_id: string | null }) => void
    const pending = new Promise<KnowledgePoint & { change_id: string | null }>((resolve) => {
      resolveUpdate = resolve
    })
    api.updateKnowledgePoint.mockReturnValueOnce(pending)
    open({ point: stored() })
    await userEvent.selectOptions(kind(), 'concept')
    const form = dialogForm()

    act(() => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })

    expect(api.updateKnowledgePoint).toHaveBeenCalledOnce()
    await act(async () => {
      resolveUpdate(stored({ change_id: 'ch1' }))
      await pending
    })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('sends one request when the save button is clicked twice', async () => {
    let resolveUpdate!: (value: KnowledgePoint & { change_id: string | null }) => void
    const pending = new Promise<KnowledgePoint & { change_id: string | null }>((resolve) => {
      resolveUpdate = resolve
    })
    api.updateKnowledgePoint.mockReturnValueOnce(pending)
    open({ point: stored() })
    await userEvent.selectOptions(kind(), 'concept')
    const save = button('Save')

    await userEvent.click(save)
    await userEvent.click(save)

    expect(api.updateKnowledgePoint).toHaveBeenCalledOnce()
    await act(async () => {
      resolveUpdate(stored({ change_id: 'ch1' }))
      await pending
    })
  })

  it('keeps the input and retries after a failed save', async () => {
    api.updateKnowledgePoint
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(stored({ definition: 'My edit', change_id: 'ch1' }))
    open({ point: stored() })
    await retype(definition(), 'My edit')
    await click('Save')

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch')
    expect(definition()).toHaveValue('My edit')
    expect(button('Save')).toBeEnabled()
    expect(onClose).not.toHaveBeenCalled()

    await click('Save')

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(api.updateKnowledgePoint).toHaveBeenCalledTimes(2)
    expect(api.updateKnowledgePoint).toHaveBeenLastCalledWith('p1', { base_version: 'v1', definition: 'My edit' })
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onSaved).toHaveBeenCalledWith({ term: 'TLB', change_id: 'ch1' })
  })
})

describe('retrying after a failure', () => {
  it('keeps the input and sends the same submission_id, with a new one for the next dialog', async () => {
    api.createKnowledgePoint.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(stored())
    const first = open({ initialTerm: 'TLB' })
    await click('Add')

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch')
    expect(term()).toHaveValue('TLB')
    await click('Add')
    first.unmount()
    open({ initialTerm: 'TLB' })
    await click('Add')

    const ids = api.createKnowledgePoint.mock.calls.map(([draft]) => draft.submission_id)
    expect(ids[0]).toBeTruthy()
    expect(ids[1]).toBe(ids[0])
    expect(ids[2]).not.toBe(ids[0])
  })

  it('explains a failure in Chinese', async () => {
    setTestLanguage('zh')
    api.createKnowledgePoint.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    open({ initialTerm: 'TLB' })

    await userEvent.click(screen.getByRole('button', { name: '添加' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('网络请求失败。请检查网络连接后重试。')
  })
})
