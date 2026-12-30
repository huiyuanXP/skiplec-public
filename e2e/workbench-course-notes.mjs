import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { workbenchResponse } from './workbench-fixture.mjs'
import { expect } from './workbench-wait.mjs'

const CARD_TASK = 'card-task-1'
const CARD_TITLE = 'Generating Card'
const EMPTY_TITLE = 'No notes in this course yet'
const UPLOAD_LABEL = 'Upload materials'
const EMPTY_PAPERS = 'No papers yet. Upload a PDF to start reading here.'

function makeNote(taskId, title, extra = {}) {
  return {
    taskId,
    title,
    fileName: taskId + '.md',
    content: `# ${title}\n\nCourse notes for ${title}.`,
    version: 1,
    writes: [],
    history: [],
    historySeq: 1,
    course_id: null,
    folder_id: null,
    pinned: false,
    ...extra,
  }
}

function fixtureApi(api, state) {
  const knownNotes = new Map(state.notes.map((entry) => [entry.taskId, entry]))
  const cardTask = {
    task_id: CARD_TASK,
    type: 'note_generation',
    status: 'processing',
    progress: 35,
    created_at: '2026-12-25T10:00:00Z',
    updated_at: '2026-12-25T10:00:30Z',
    model: 'smoke-model',
    original_filename: 'lecture.pdf',
    short_id: CARD_TASK,
    display_name: CARD_TITLE,
    current_step: 'generating',
  }
  api((input) => {
    const { method, path } = input
    if (method === 'GET' && path === '/api/html_notes/courses/') return { json: state.courses }
    if (method === 'GET' && path === '/api/html_notes/folders/') return { json: state.folders }
    if (method === 'GET' && path === '/api/progress/courses') return { json: [] }
    if (method === 'GET' && path === '/api/html_notes/list') {
      if (state.listFails) return { status: 500, json: { detail: 'notes list failed' } }
      return {
        json: state.notes.map((entry) => ({
          task_id: entry.taskId,
          file_name: entry.fileName,
          display_name: entry.title,
          note_type: 'markdown',
          size: Buffer.byteLength(entry.content),
          mtime: 1735689600,
          folder_id: entry.folder_id ?? null,
          course_id: entry.course_id ?? null,
          pinned: !!entry.pinned,
        })),
      }
    }
    if (method === 'GET' && path === '/api/file_parser/tasks/active') {
      return { json: { tasks: state.cardActive ? [cardTask] : [] } }
    }
    if (method === 'GET' && path === '/api/file_parser/tasks/unfinished-folders') {
      return { json: { folders: [] } }
    }
    if (method === 'GET' && path === '/api/file_parser/task/' + CARD_TASK) {
      return { json: cardTask }
    }
    if (method === 'GET' && path === '/api/paper_reader/list') return { json: [] }
    if (method === 'GET' && path === '/api/paper_reader/settings/translation-options') {
      return {
        json: {
          translate_tables: true,
          translate_mineru_non_translatable_text: true,
          table_skip_word_threshold: 3,
          force_translate_table_header_edges: true,
        },
      }
    }
    if (method === 'GET' && path.startsWith('/api/knowledge-map/notes/')) {
      const taskId = decodeURIComponent(path.slice('/api/knowledge-map/notes/'.length))
      const entry = state.notes.find((candidate) => candidate.taskId === taskId)
      return {
        json: {
          task_id: taskId,
          title: entry?.title ?? taskId,
          course_id: entry?.course_id ?? null,
          sections: [],
          points: [],
          edges: [],
          earlier_truncated: false,
        },
      }
    }
    for (const candidate of state.notes) knownNotes.set(candidate.taskId, candidate)
    const entry = [...knownNotes.values()].find((candidate) => path.split('/').includes(candidate.taskId))
    if (entry) return workbenchResponse(entry, input)
    return null
  })
}

const tab = (target, id) => target.getByRole('navigation', { name: 'Workspace' }).locator(`[data-app-tab="${id}"]`)
const sidebar = (target) => target.locator('aside[data-onboarding="sidebar"]')
const noteTitles = (target) => sidebar(target).locator('[data-row] [data-row-open] > span > span')
const courseButton = (target) =>
  sidebar(target).locator('button[aria-haspopup="menu"][aria-label$=": Switch and list actions"]')
const courseLabel = (name) => `${name}: Switch and list actions`
const headerTitle = (target) => target.locator('[data-panel-header] h1')
const sidebarCard = (target) => sidebar(target).getByText(CARD_TITLE, { exact: true })

async function openCourses(target) {
  await tab(target, 'courses').click()
  await target.waitForURL((url) => url.pathname === '/courses')
  await expect(target.getByRole('heading', { name: 'Courses', exact: true }), 'the courses page stays open').toBeVisible()
}

async function openCourse(target, name) {
  const row = target
    .locator('ul[aria-label="Courses"] > li')
    .filter({ has: target.getByRole('link', { name, exact: true }) })
  await expect(row, `the course row for ${name}`).toHaveCount(1)
  await row.getByRole('button', { name: 'Open notes', exact: true }).click()
  await target.waitForURL((url) => url.pathname === '/html-notes')
}

async function switchCourse(target, name) {
  await courseButton(target).click()
  await target.getByRole('menu').getByRole('menuitemradio', { name, exact: true }).click()
  await expect(courseButton(target), `the sidebar shows course ${name}`).toHaveAttribute('aria-label', courseLabel(name))
}

async function expectNote(target, note, courseName, label) {
  await expect(headerTitle(target), `${label}: header title`).toHaveText(note.title)
  await expect(target.locator('.tiptap h1'), `${label}: body heading`).toHaveText(note.title)
  await expect(courseButton(target), `${label}: course button`).toHaveAttribute('aria-label', courseLabel(courseName))
  await expect(courseButton(target), `${label}: course button text`).toContainText(courseName)
  await expect
    .poll(() => new URL(target.url()).searchParams.get('note'), { message: `${label}: URL note` })
    .toBe(note.taskId)
}

async function expectCard(target, courseName, noteTaskId, label) {
  await expect(headerTitle(target), `${label}: header title`).toHaveText(CARD_TITLE)
  await expect(
    target.locator('[data-onboarding="note-panel"]').getByRole('heading', { name: CARD_TITLE, level: 2 }),
    `${label}: generating card`,
  ).toBeVisible()
  await expect(courseButton(target), `${label}: course button`).toHaveAttribute('aria-label', courseLabel(courseName))
  await expect(courseButton(target), `${label}: course button text`).toContainText(courseName)
  await expect
    .poll(() => new URL(target.url()).searchParams.get('note'), { message: `${label}: URL note` })
    .toBe(noteTaskId)
}

async function expectEmpty(target, label, courseName = 'Empty') {
  await expect(target.getByText(EMPTY_TITLE, { exact: true }), `${label}: empty message`).toBeVisible()
  await expect(target.getByRole('button', { name: UPLOAD_LABEL, exact: true }), `${label}: upload button`).toBeVisible()
  await expect(headerTitle(target), `${label}: header title`).toHaveText('Select a note to view')
  await expect(courseButton(target), `${label}: course button`).toHaveAttribute('aria-label', courseLabel(courseName))
  await expect(courseButton(target), `${label}: course button text`).toContainText(courseName)
  await expect
    .poll(() => new URL(target.url()).searchParams.has('note'), { message: `${label}: URL has no note` })
    .toBe(false)
}

async function expectFirstListedNote(target, state, courseName, courseId, label) {
  await expect(courseButton(target), `${label}: course button`).toHaveAttribute('aria-label', courseLabel(courseName))
  const first = noteTitles(target).first()
  await expect(first, `${label}: first sidebar note`).toBeVisible()
  const title = (await first.textContent()).trim()
  const note = state.notes.find(
    (candidate) => candidate.title === title && (candidate.course_id ?? null) === courseId,
  )
  assert.ok(note, `${label}: "${title}" is a note of ${courseName}`)
  await expectNote(target, note, courseName, label)
  return note
}

async function clickSidebarNote(target, note, courseName, label) {
  const title = sidebar(target).getByText(note.title, { exact: true })
  await expect(title, `${label}: sidebar note ${note.title}`).toBeVisible()
  await title.click()
  await expectNote(target, note, courseName, label)
}

export default async function courseNotes({ page, context, api, checkpoint }) {
  const mathPinned = makeNote('math-pinned', 'Math Pinned', { course_id: 'math', pinned: true })
  const mathFolder = makeNote('math-folder', 'Math Folder', { course_id: 'math', folder_id: 'week-1' })
  const mathLoose = makeNote('math-loose', 'Math Loose', { course_id: 'math' })
  const mathExtra = makeNote('math-extra', 'Math Extra', { course_id: 'math' })
  const physicsA = makeNote('physics-a', 'Physics A', { course_id: 'physics' })
  const physicsB = makeNote('physics-b', 'Physics B', { course_id: 'physics' })
  const uncategorized = makeNote('uncategorized', 'Uncategorized Note')
  const state = {
    courses: [
      { id: 'math', name: 'Math', sort_order: 0, prerequisite_ids: [], created_at: '', updated_at: '' },
      { id: 'physics', name: 'Physics', sort_order: 1, prerequisite_ids: [], created_at: '', updated_at: '' },
      { id: 'empty', name: 'Empty', sort_order: 2, prerequisite_ids: [], created_at: '', updated_at: '' },
    ],
    folders: [
      {
        id: 'week-1',
        name: 'Week 1',
        sort_order: 0,
        is_collapsed: false,
        course_id: 'math',
        created_at: '',
        updated_at: '',
      },
    ],
    notes: [mathPinned, mathFolder, mathLoose, mathExtra, physicsA, physicsB, uncategorized],
    cardActive: false,
  }
  fixtureApi(api, state)

  await page.goto('/courses')
  await expect(page.getByRole('heading', { name: 'Courses', exact: true }), 'step 1: the courses page').toBeVisible()
  await openCourse(page, 'Math')
  const firstMath = await expectFirstListedNote(page, state, 'Math', 'math', 'step 1: math opens its first note')
  await checkpoint('course-notes-1-math-first')

  await clickSidebarNote(page, mathLoose, 'Math', 'step 2: another math note')
  await checkpoint('course-notes-2-math-other')
  await switchCourse(page, 'Physics')
  const firstPhysics = await expectFirstListedNote(
    page,
    state,
    'Physics',
    'physics',
    'step 2: physics opens its first note',
  )
  await checkpoint('course-notes-2-physics-first')
  await clickSidebarNote(page, physicsB, 'Physics', 'step 2: another physics note')
  await checkpoint('course-notes-2-physics-other')
  await switchCourse(page, 'Math')
  await expectNote(page, mathLoose, 'Math', 'step 2: math returns to its note')
  await checkpoint('course-notes-2-math-return')

  await tab(page, 'paper-reader').click()
  await page.waitForURL('**/paper-reader**')
  await expect(page.getByText(EMPTY_PAPERS), 'step 3: the papers page is open').toBeVisible()
  await tab(page, 'html-notes').click()
  await page.waitForURL((url) => url.pathname === '/html-notes' && url.searchParams.get('note') === mathLoose.taskId)
  await expectNote(page, mathLoose, 'Math', 'step 3: notes returns to the same note')
  await checkpoint('course-notes-3-after-papers-return')
  await page.reload()
  await expectNote(page, mathLoose, 'Math', 'step 3: reload keeps the same note')
  await checkpoint('course-notes-3-after-reload')
  await openCourses(page)
  await openCourse(page, 'Physics')
  await expectNote(page, physicsB, 'Physics', 'step 3: physics opens its last viewed note')
  await checkpoint('course-notes-3-physics-from-courses')
  assert.notEqual(firstMath.taskId, mathLoose.taskId)
  assert.notEqual(firstPhysics.taskId, physicsB.taskId)

  await switchCourse(page, 'Empty')
  await expectEmpty(page, 'step 4: empty course')
  await checkpoint('course-notes-4-empty')
  await page.reload()
  await expectEmpty(page, 'step 4: empty course after reload')
  await checkpoint('course-notes-4-empty-reloaded')
  await page.getByRole('button', { name: 'Light', exact: true }).click()
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'))
  await checkpoint('course-notes-4-empty-dark')
  await page.getByRole('button', { name: 'Dark', exact: true }).click()
  await page.waitForFunction(() => !document.documentElement.classList.contains('dark'))
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.locator('[data-onboarding="mobile-sidebar"]'), 'step 4: narrow layout').toBeVisible()
  const mobileDrawer = page.locator('[role="dialog"][aria-modal="true"]')
  await expect(mobileDrawer, 'step 4: narrow panel drawer').toBeVisible()
  await page.keyboard.press('Escape')
  await expect(mobileDrawer, 'step 4: narrow panel drawer closes').toBeHidden()
  await expect(page.getByText(EMPTY_TITLE, { exact: true }), 'step 4: narrow empty message').toBeVisible()
  await expect(page.getByRole('button', { name: UPLOAD_LABEL, exact: true }), 'step 4: narrow upload button').toBeVisible()
  await checkpoint('course-notes-4-empty-narrow')
  await page.setViewportSize({ width: 1440, height: 900 })
  await expectEmpty(page, 'step 4: empty course after narrow view')
  await page.getByRole('button', { name: UPLOAD_LABEL, exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Create New Note', exact: true }), 'step 4: new note dialog').toBeVisible()
  await checkpoint('course-notes-4-new-note-dialog')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Create New Note', exact: true }), 'step 4: dialog closes').toHaveCount(0)
  await page.goBack()
  await expectNote(page, physicsB, 'Physics', 'step 4: back returns to the previous note and course')
  await checkpoint('course-notes-4-back')

  await switchCourse(page, 'Math')
  await expectNote(page, mathLoose, 'Math', 'step 5: switch to math')
  await switchCourse(page, 'Physics')
  await expectNote(page, physicsB, 'Physics', 'step 5: switch to physics')
  await switchCourse(page, 'Math')
  await expectNote(page, mathLoose, 'Math', 'step 5: switch back to math')
  await checkpoint('course-notes-5-after-switches')
  await page.goBack()
  await expectNote(page, physicsB, 'Physics', 'step 5: back returns to physics')
  await checkpoint('course-notes-5-back-physics')
  await page.goBack()
  await expectNote(page, mathLoose, 'Math', 'step 5: back returns to math')
  await checkpoint('course-notes-5-back-math')
  await page.goForward()
  await expectNote(page, physicsB, 'Physics', 'step 5: forward returns to physics')
  await page.goForward()
  await expectNote(page, mathLoose, 'Math', 'step 5: forward returns to math')
  await checkpoint('course-notes-5-forward-math')

  await page.goto(`/html-notes?note=${physicsA.taskId}&panel=map`)
  await expectNote(page, physicsA, 'Physics', 'step 6: link opens the physics note')
  const mapPanel = page.locator('section[data-panel="map"]')
  await expect(mapPanel, 'step 6: map panel is visible').toBeVisible()
  await expect(mapPanel.getByText('No knowledge points in this note yet', { exact: true }), 'step 6: map loads').toBeVisible()
  assert.equal(new URL(page.url()).searchParams.get('panel'), 'map', 'step 6: address names the map panel: ' + page.url())
  await checkpoint('course-notes-6-physics-note-map')
  await page.reload()
  await expectNote(page, physicsA, 'Physics', 'step 6: reload keeps the linked physics note')
  await expect(mapPanel, 'step 6: map panel stays visible after reload').toBeVisible()
  await expect(mapPanel.getByText('No knowledge points in this note yet', { exact: true }), 'step 6: map reloads').toBeVisible()
  assert.equal(new URL(page.url()).searchParams.get('panel'), 'map', 'step 6: reload keeps panel=map: ' + page.url())
  await checkpoint('course-notes-6-map-after-reload')

  await switchCourse(page, 'Math')
  await expectNote(page, mathLoose, 'Math', 'step 7: math last note before removal')
  state.notes = state.notes.filter((entry) => entry.taskId !== mathLoose.taskId)
  await openCourses(page)
  await openCourse(page, 'Math')
  const afterDelete = await expectFirstListedNote(
    page,
    state,
    'Math',
    'math',
    'step 7: deleted last note opens the first listed note',
  )
  assert.notEqual(afterDelete.taskId, mathLoose.taskId)
  await checkpoint('course-notes-7-deleted-last-first')
  await clickSidebarNote(page, mathFolder, 'Math', 'step 7: choose the folder note')
  const moved = state.notes.find((entry) => entry.taskId === mathFolder.taskId)
  assert.ok(moved)
  moved.course_id = 'physics'
  moved.folder_id = null
  await openCourses(page)
  await openCourse(page, 'Math')
  const afterMove = await expectFirstListedNote(
    page,
    state,
    'Math',
    'math',
    'step 7: moved last note opens the first listed note',
  )
  assert.notEqual(afterMove.taskId, mathFolder.taskId)
  await checkpoint('course-notes-7-moved-last-first')

  state.cardActive = true
  await page.reload()
  await expectNote(page, mathPinned, 'Math', 'step 8: reload keeps the math note with a card listed')
  await expect(sidebarCard(page), 'step 8: card listed in the sidebar').toBeVisible()
  await checkpoint('course-notes-8-card-listed')
  await sidebarCard(page).click()
  await expectCard(page, 'Math', mathPinned.taskId, 'step 8: card opens')
  await checkpoint('course-notes-8-card-open')
  await switchCourse(page, 'Physics')
  await expectNote(page, physicsA, 'Physics', 'step 8: switching to physics opens its note')
  await expect(sidebarCard(page), 'step 8: card stays listed after switching to physics').toBeVisible()
  await checkpoint('course-notes-8-physics-with-card')
  await sidebarCard(page).click()
  await expectCard(page, 'Physics', physicsA.taskId, 'step 8: card opens from physics')
  await checkpoint('course-notes-8-card-open-from-physics')
  await switchCourse(page, 'Empty')
  await expectEmpty(page, 'step 8: switching to empty from a card')
  await checkpoint('course-notes-8-empty-after-card')
  state.cardActive = false

  await switchCourse(page, 'Physics')
  await expectNote(page, physicsA, 'Physics', 'step 9: first tab opens physics')
  const other = await context.newPage()
  other.setDefaultTimeout(12_000)
  try {
    const before = new URL(page.url())
    await other.goto('/html-notes')
    await expectNote(other, physicsA, 'Physics', 'step 9: second tab opens the same course note')
    await switchCourse(other, 'Math')
    await expectNote(other, mathPinned, 'Math', 'step 9: second tab switches to math')
    await checkpoint('course-notes-9-second-tab-math', other)
    await expectNote(page, physicsA, 'Physics', 'step 9: first tab keeps its note and course')
    const after = new URL(page.url())
    assert.equal(after.pathname, before.pathname, 'step 9: first tab path stays: ' + page.url())
    assert.equal(after.searchParams.get('note'), before.searchParams.get('note'), 'step 9: first tab note stays: ' + page.url())
    await checkpoint('course-notes-9-first-tab-unchanged')
  } finally {
    await other.close()
  }

  const restoredNotes = state.notes
  state.notes = []
  state.cardActive = true
  await openCourses(page)
  await openCourse(page, 'Math')
  await expect(sidebarCard(page), 'step 10: card listed with no notes').toBeVisible()
  await sidebarCard(page).click()
  await expect(headerTitle(page), 'step 10: card header title').toHaveText(CARD_TITLE)
  await expect(
    page.locator('[data-onboarding="note-panel"]').getByRole('heading', { name: CARD_TITLE, level: 2 }),
    'step 10: generating card on screen',
  ).toBeVisible()
  await expect(courseButton(page), 'step 10: card opens in math').toHaveAttribute('aria-label', courseLabel('Math'))
  await expect(page.getByText(EMPTY_TITLE, { exact: true }), 'step 10: no empty state over a card').toHaveCount(0)
  await checkpoint('course-notes-10-card-no-notes')
  await switchCourse(page, 'Empty')
  await expectEmpty(page, 'step 10: zero notes after switching to empty')
  await checkpoint('course-notes-10-empty-zero-notes')
  await switchCourse(page, 'Math')
  await expectEmpty(page, 'step 10: math empty with no notes', 'Math')
  await checkpoint('course-notes-10-math-empty')

  state.cardActive = false
  state.notes = restoredNotes
  const targetNote = restoredNotes.find((entry) => entry.course_id === 'physics') ?? restoredNotes[0]
  assert.ok(targetNote, 'step 11: a note exists to restore')
  state.listFails = true
  const failed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/html_notes/list')
  await page.goto(`/html-notes?note=${targetNote.taskId}`)
  assert.equal((await failed).status(), 500)
  await courseButton(page).click()
  await expect(
    page.getByRole('menuitem', { name: 'Refresh', exact: true }),
    'step 11: the list request ended',
  ).toBeEnabled()
  await page.keyboard.press('Escape')
  const listFailure = page.locator('[data-onboarding="note-panel"]').getByRole('alert')
  await expect(listFailure, 'step 11: failed note list says so').toContainText('Your notes could not be loaded.')
  await expect(
    page.getByText(EMPTY_TITLE, { exact: true }),
    'step 11: failed note list shows no course empty state',
  ).toHaveCount(0)
  await expect(
    page.getByRole('button', { name: UPLOAD_LABEL, exact: true }),
    'step 11: failed note list has no upload button',
  ).toHaveCount(0)
  await checkpoint('course-notes-11-list-failed')
  state.listFails = false
  await listFailure.getByRole('button', { name: 'Retry', exact: true }).click()
  await expectNote(page, targetNote, 'Physics', 'step 11: Retry opens the note after the list recovers')
  await checkpoint('course-notes-11-list-restored')
}
