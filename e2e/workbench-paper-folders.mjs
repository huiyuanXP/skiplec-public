/**
 * Paper folders in the workbench: folder creation, rename, reorder, delete and restore,
 * paper moves with undo, uploads into folders, search reveal, keyboard moves and the
 * 390px layout. A small in-memory server keeps the folder versions and paper placements
 * the contract describes so undo and conflict requests can be checked exactly.
 */
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import {
  PAPER_TASK,
  PAPER_TITLE,
  SECOND_PAPER_TASK,
  SECOND_PAPER_TITLE,
  buildPaperMarkdown,
  paperFixture,
} from './workbench-paper-fixture.mjs'
import { expect, showPanel, stableBox } from './workbench-wait.mjs'

const PAPER_FILE = 'paper.md'
const UPLOAD_FILE = 'note.md'
const SMOKE_ROW = `${PAPER_TASK}-${PAPER_FILE}`
const SECOND_ROW = `${SECOND_PAPER_TASK}-${PAPER_FILE}`
const uploadRow = (id) => `${id}-${UPLOAD_FILE}`
const PAPER_TIME = '2026-01-01T00:00:00Z'
const UPLOAD_BODY = 'Uploaded paper passage.'
const COURSE = {
  id: 'course-physics',
  name: 'Physics 202',
  sort_order: 0,
  prerequisite_ids: [],
  created_at: PAPER_TIME,
  updated_at: PAPER_TIME,
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function emptyWorkspace() {
  return { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } }
}

function uploadedBlocks() {
  return [
    {
      id: 'p1-b1',
      pageIndex: 0,
      type: 'text',
      bbox: [40, 80, 540, 120],
      text: UPLOAD_BODY,
      isTranslatableText: true,
    },
  ]
}

const rowIds = (library, scope) =>
  library.locator(`${scope} [data-row]`).evaluateAll((rows) => rows.map((row) => row.dataset.row))

async function waitRowIds(library, scope, expected, label) {
  await expect.poll(() => rowIds(library, scope), label).toEqual(expected)
}

const folderIds = (library) =>
  library.locator('[data-folder]').evaluateAll((folders) => folders.map((folder) => folder.dataset.folder))

const folderRow = (id) => `[data-folder="${id}"]`

async function mouseDrag(page, from, to) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(from.x + 8, from.y + 3, { steps: 3 })
  await page.mouse.move(to.x, to.y, { steps: 14 })
  await page.waitForTimeout(120)
  await page.mouse.up()
  await page.waitForTimeout(80)
}

const boxOf = async (locator) => {
  await locator.scrollIntoViewIfNeeded()
  return stableBox(locator)
}

const point = (box, yFraction, xFraction = 0.55) => ({
  x: box.x + box.width * xFraction,
  y: box.y + box.height * yFraction,
})

async function dragRowIntoFolder(page, library, rowId, folderId) {
  const source = await boxOf(library.locator(`[data-row="${rowId}"]`))
  const target = await boxOf(library.locator(`[data-folder-head="${folderId}"]`))
  await mouseDrag(page, point(source, 0.5), point(target, 0.5))
}

async function dragRowOntoRow(page, library, sourceId, targetId, placement = 'before') {
  const source = await boxOf(library.locator(`[data-row="${sourceId}"]`))
  const target = await boxOf(library.locator(`[data-row="${targetId}"]`))
  await mouseDrag(page, point(source, 0.5), point(target, placement === 'before' ? 0.25 : 0.75))
}

export default async function paperFolders({ page, context, api, navigate, open, checkpoint }) {
  const fixture = {
    folders: [],
    papers: [
      {
        taskId: PAPER_TASK,
        fileName: PAPER_FILE,
        displayName: PAPER_TITLE,
        mtime: 3,
        createdAt: PAPER_TIME,
        folderId: null,
        courseId: null,
        placementVersion: 0,
        sortOrder: 0,
        size: 1200,
        parseStatus: 'completed',
      },
      {
        taskId: SECOND_PAPER_TASK,
        fileName: PAPER_FILE,
        displayName: SECOND_PAPER_TITLE,
        mtime: 2,
        createdAt: PAPER_TIME,
        folderId: null,
        courseId: null,
        placementVersion: 0,
        sortOrder: 1,
        size: 1100,
        parseStatus: 'completed',
      },
    ],
    folderRequests: [],
    moveRequests: [],
    reorderRequests: [],
    uploadRequests: [],
    trashRestores: [],
    searchRequests: [],
    failNextMove: null,
    createDelayMs: 0,
    uploadSeq: 0,
  }

  const activeFolders = () =>
    fixture.folders
      .filter((folder) => !folder.trashed)
      .sort((left, right) => left.sort_order - right.sort_order || left.created_at.localeCompare(right.created_at))
  const folderRecord = (id) => fixture.folders.find((folder) => folder.id === id)
  const paperRecord = (taskId) => fixture.papers.find((paper) => paper.taskId === taskId)
  const publicFolder = (folder) => ({
    id: folder.id,
    name: folder.name,
    sort_order: folder.sort_order,
    is_collapsed: folder.is_collapsed,
    course_id: folder.course_id,
    version: folder.version,
    created_at: folder.created_at,
    updated_at: folder.updated_at,
  })
  const courseExists = (id) => id === COURSE.id
  const nextFolderTime = () => `2026-01-01T00:00:0${fixture.folders.length + 1}Z`

  api(async ({ method, path, request, url }) => {
    if (method === 'GET' && path === '/api/html_notes/courses/') return { json: [COURSE] }
    if (method === 'GET' && path === '/api/paper_reader/folders') {
      return { json: activeFolders().map(publicFolder) }
    }
    if (method === 'POST' && path === '/api/paper_reader/folders') {
      const body = request.postDataJSON()
      const entry = { method, path, body, status: null }
      fixture.folderRequests.push(entry)
      if (body.course_id != null && !courseExists(body.course_id)) {
        entry.status = 404
        return { status: 404, json: { detail: 'Course not found' } }
      }
      const delay = fixture.createDelayMs
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      const existing = fixture.folders.find((folder) => folder.id === body.folder_id && !folder.trashed)
      if (existing) {
        entry.status = 201
        return { status: 201, json: publicFolder(existing) }
      }
      const timestamp = nextFolderTime()
      const record = {
        id: body.folder_id,
        name: body.name.trim(),
        sort_order: activeFolders().reduce((max, folder) => Math.max(max, folder.sort_order), -1) + 1,
        is_collapsed: false,
        course_id: body.course_id ?? null,
        version: 1,
        created_at: timestamp,
        updated_at: timestamp,
        trashed: false,
      }
      fixture.folders.push(record)
      entry.status = 201
      return { status: 201, json: publicFolder(record) }
    }
    if (method === 'PUT' && path === '/api/paper_reader/folders/order') {
      const body = request.postDataJSON()
      const entry = { method, path, body, status: null }
      fixture.folderRequests.push(entry)
      const requested = body.folders ?? []
      const ids = requested.map((item) => item.folder_id)
      if (new Set(ids).size !== ids.length) {
        entry.status = 422
        return { status: 422, json: { detail: 'Duplicate folder IDs' } }
      }
      const byId = new Map(activeFolders().map((folder) => [folder.id, folder]))
      for (const item of requested) {
        if (!byId.has(item.folder_id)) {
          entry.status = 404
          return { status: 404, json: { detail: 'Folder not found' } }
        }
      }
      const changes = []
      for (const [position, item] of requested.entries()) {
        const current = byId.get(item.folder_id)
        if (current.sort_order === position) continue
        if (item.base_version !== current.version) {
          entry.status = 409
          return { status: 409, json: { detail: 'This folder changed since it was loaded' } }
        }
        changes.push([current, position])
      }
      for (const [current, position] of changes) {
        current.sort_order = position
        current.version += 1
        current.updated_at = PAPER_TIME
      }
      entry.status = 200
      return { json: activeFolders().map(publicFolder) }
    }
    const folderMatch = /^\/api\/paper_reader\/folders\/([^/]+)$/.exec(path)
    if (folderMatch && method === 'PATCH') {
      const id = decodeURIComponent(folderMatch[1])
      const body = request.postDataJSON()
      const entry = { method, path, body, status: null }
      fixture.folderRequests.push(entry)
      const current = folderRecord(id)
      if (!current || current.trashed) {
        entry.status = 404
        return { status: 404, json: { detail: 'Folder not found' } }
      }
      const desiredName = body.name === undefined ? current.name : body.name.trim()
      const desiredCollapsed = body.is_collapsed === undefined ? current.is_collapsed : body.is_collapsed
      const nameChanged = desiredName !== current.name
      if (!nameChanged && desiredCollapsed === current.is_collapsed) {
        entry.status = 200
        return { json: publicFolder(current) }
      }
      if (body.base_version !== current.version) {
        entry.status = 409
        return { status: 409, json: { detail: 'This folder changed since it was loaded' } }
      }
      current.name = desiredName
      current.is_collapsed = desiredCollapsed
      if (nameChanged) current.version += 1
      current.updated_at = PAPER_TIME
      entry.status = 200
      return { json: publicFolder(current) }
    }
    if (folderMatch && method === 'DELETE') {
      const id = decodeURIComponent(folderMatch[1])
      const baseVersion = Number(url.searchParams.get('base_version'))
      const entry = { method, path, query: { base_version: baseVersion }, status: null }
      fixture.folderRequests.push(entry)
      const current = folderRecord(id)
      if (!current || current.trashed) {
        entry.status = 404
        return { status: 404, json: { detail: 'Folder not found' } }
      }
      if (current.version !== baseVersion) {
        entry.status = 409
        return { status: 409, json: { detail: 'This folder changed since it was loaded' } }
      }
      current.trashed = true
      entry.status = 200
      return { json: { success: true } }
    }
    if (method === 'POST' && path === '/api/paper_reader/papers/move') {
      const body = request.postDataJSON()
      const entry = { method, path, body, status: null }
      fixture.moveRequests.push(entry)
      if (fixture.failNextMove !== null) {
        const status = fixture.failNextMove
        fixture.failNextMove = null
        entry.status = status
        return { status, json: { detail: 'move failed' } }
      }
      const moves = body.moves ?? []
      const byId = new Map(activeFolders().map((folder) => [folder.id, folder]))
      const targets = []
      for (const move of moves) {
        if (move.folder_id != null) {
          const folder = byId.get(move.folder_id)
          if (!folder) {
            entry.status = 404
            return { status: 404, json: { detail: 'Folder not found' } }
          }
          targets.push({ folderId: folder.id, courseId: folder.course_id ?? null, keepCourse: false })
        } else if (Object.hasOwn(move, 'course_id')) {
          if (move.course_id != null && !courseExists(move.course_id)) {
            entry.status = 404
            return { status: 404, json: { detail: 'Course not found' } }
          }
          targets.push({ folderId: null, courseId: move.course_id ?? null, keepCourse: false })
        } else {
          targets.push({ folderId: null, courseId: null, keepCourse: true })
        }
      }
      const results = []
      for (const [index, move] of moves.entries()) {
        const paper = paperRecord(move.task_id)
        const target = targets[index]
        if (!paper) {
          results.push({
            task_id: move.task_id,
            ok: false,
            error: 'not_found',
            folder_id: null,
            course_id: null,
            placement_version: 0,
          })
          continue
        }
        const targetCourse = target.keepCourse ? paper.courseId : target.courseId
        if (target.folderId === paper.folderId && targetCourse === paper.courseId) {
          results.push({
            task_id: paper.taskId,
            ok: true,
            folder_id: paper.folderId,
            course_id: paper.courseId,
            placement_version: paper.placementVersion,
          })
          continue
        }
        if (move.base_version !== paper.placementVersion) {
          results.push({
            task_id: paper.taskId,
            ok: false,
            error: 'conflict',
            folder_id: paper.folderId,
            course_id: paper.courseId,
            placement_version: paper.placementVersion,
          })
          continue
        }
        paper.folderId = target.folderId
        paper.courseId = targetCourse
        paper.placementVersion += 1
        results.push({
          task_id: paper.taskId,
          ok: true,
          folder_id: paper.folderId,
          course_id: paper.courseId,
          placement_version: paper.placementVersion,
        })
      }
      entry.status = 200
      return { json: { results } }
    }
    if (method === 'PATCH' && path === '/api/paper_reader/task/reorder') {
      const body = request.postDataJSON()
      const entry = { method, path, body, status: null }
      fixture.reorderRequests.push(entry)
      const ids = body.task_ids ?? []
      if (ids.some((id) => !paperRecord(id))) {
        entry.status = 404
        return { status: 404, json: { detail: 'Paper not found' } }
      }
      ids.forEach((id, index) => {
        paperRecord(id).sortOrder = index
      })
      entry.status = 200
      return { json: { success: true } }
    }
    if (method === 'GET' && path === '/api/paper_reader/list') {
      const knownFolders = new Set(activeFolders().map((folder) => folder.id))
      const items = [...fixture.papers]
        .sort((left, right) => left.sortOrder - right.sortOrder || right.mtime - left.mtime)
        .map((paper) => ({
          task_id: paper.taskId,
          file_name: paper.fileName,
          display_name: paper.displayName,
          mtime: paper.mtime,
          size: paper.size,
          created_at: paper.createdAt,
          note_type: 'markdown',
          folder_id: paper.folderId && knownFolders.has(paper.folderId) ? paper.folderId : null,
          placement_version: paper.placementVersion,
          course_id: paper.courseId && courseExists(paper.courseId) ? paper.courseId : null,
          sort_order: paper.sortOrder,
          parse_status: paper.parseStatus,
          parse_error: null,
          parse_task_id: null,
        }))
      return { json: items }
    }
    if (method === 'POST' && path === '/api/paper_reader/upload') {
      const fields = await new Response(request.postDataBuffer(), { headers: request.headers() }).formData()
      const pdf = fields.get('pdf_file')
      const pdfName = pdf && typeof pdf === 'object' && 'name' in pdf ? String(pdf.name) : ''
      const rawDisplay = fields.get('display_name')
      const rawFolder = fields.get('folder_id')
      const rawCourse = fields.get('course_id')
      const hasCourseId = fields.has('course_id')
      const folderId = typeof rawFolder === 'string' && rawFolder ? rawFolder : null
      const courseId = typeof rawCourse === 'string' && rawCourse ? rawCourse : null
      const targetFolder = folderId ? activeFolders().find((folder) => folder.id === folderId) : undefined
      let resolvedFolderId = null
      let resolvedCourseId = null
      if (targetFolder) {
        resolvedFolderId = targetFolder.id
        resolvedCourseId = targetFolder.course_id ?? null
      } else if (courseId && courseExists(courseId)) {
        resolvedCourseId = courseId
      }
      const displayName =
        (typeof rawDisplay === 'string' && rawDisplay.trim()) || pdfName.replace(/\.pdf$/i, '') || 'Paper'
      const id = `upload-${++fixture.uploadSeq}`
      const createdAt = `2026-01-02T00:00:0${fixture.uploadSeq}Z`
      const sortOrder = fixture.papers.reduce((max, paper) => Math.max(max, paper.sortOrder), -1) + 1
      const paper = {
        taskId: id,
        fileName: UPLOAD_FILE,
        displayName,
        mtime: 1 - fixture.uploadSeq * 0.1,
        createdAt,
        folderId: resolvedFolderId,
        courseId: resolvedCourseId,
        placementVersion: 0,
        sortOrder,
        size: pdf && typeof pdf === 'object' && 'size' in pdf ? Number(pdf.size) || 100 : 100,
        parseStatus: 'completed',
      }
      fixture.papers.push(paper)
      fixture.uploadRequests.push({
        method,
        path,
        pdfName,
        displayName: typeof rawDisplay === 'string' ? rawDisplay : null,
        folderId,
        courseId,
        hasCourseId,
        resolvedFolderId,
        resolvedCourseId,
        status: 200,
      })
      return {
        json: {
          task_id: id,
          document_id: id,
          file_name: UPLOAD_FILE,
          markdown_file_name: UPLOAD_FILE,
          display_name: displayName,
          mtime: paper.mtime,
          size: paper.size,
          created_at: createdAt,
          note_type: 'markdown',
          folder_id: resolvedFolderId,
          placement_version: 0,
          course_id: resolvedCourseId,
          sort_order: sortOrder,
          parse_status: 'completed',
          parse_error: null,
          parse_task_id: null,
          status: 'completed',
        },
      }
    }
    const uploadTask = /^\/api\/paper_reader\/task\/(upload-\d+)(\/.*)$/.exec(path)
    if (uploadTask && method === 'GET') {
      const paper = paperRecord(uploadTask[1])
      if (!paper) return null
      const rest = uploadTask[2]
      if (rest === `/markdown/${UPLOAD_FILE}`) {
        return { contentType: 'text/markdown', body: buildPaperMarkdown(paper.displayName, uploadedBlocks()) }
      }
      if (rest === '/mineru-layout') {
        return {
          json: {
            pages: [{ pageIndex: 0, width: 600, height: 800, blocks: uploadedBlocks() }],
            source_file: null,
          },
        }
      }
      if (rest === '/translations') {
        return {
          json: { task_id: paper.taskId, file_name: UPLOAD_FILE, target_language: 'zh-CN', translations: {} },
        }
      }
      if (rest === '/lens-workspace') {
        return {
          json: {
            task_id: paper.taskId,
            version: 0,
            workspace: emptyWorkspace(),
            paper_created_at: paper.createdAt,
          },
        }
      }
      if (rest === '/pdf-manifest') return { json: {} }
    }
    const restoreMatch = /^\/api\/html_notes\/trash\/paper_folder\/([^/]+)\/restore$/.exec(path)
    if (restoreMatch && method === 'POST') {
      const id = decodeURIComponent(restoreMatch[1])
      const body = request.postDataJSON()
      const entry = { id, body, status: 200 }
      fixture.trashRestores.push(entry)
      const folder = folderRecord(id)
      if (!folder) {
        entry.status = 404
        return { status: 404, json: { detail: 'Folder not found' } }
      }
      folder.trashed = false
      return { json: { success: true } }
    }
    if (method === 'GET' && path === '/api/search') {
      const query = url.searchParams.get('q') ?? ''
      fixture.searchRequests.push({ query })
      const needle = query.trim().toLowerCase()
      if (!needle) return null
      const matches = activeFolders().filter((folder) => folder.name.toLowerCase().includes(needle))
      if (matches.length === 0) return null
      const active = new Set(activeFolders().map((folder) => folder.id))
      return {
        json: {
          query,
          limit: 20,
          groups: [
            {
              type: 'folder',
              status: 'ok',
              next_cursor: null,
              items: matches.map((folder) => ({
                type: 'folder',
                id: folder.id,
                title: folder.name,
                folder_kind: 'paper',
                course_id: folder.course_id ?? null,
                course_name: folder.course_id ? COURSE.name : null,
                updated_at: folder.updated_at,
                paper_count: fixture.papers.filter(
                  (paper) => paper.folderId === folder.id && active.has(folder.id),
                ).length,
              })),
            },
          ],
        },
      }
    }
    return null
  })
  paperFixture(api, { secondPaper: true })

  const folderPatches = (id) =>
    fixture.folderRequests.filter(
      (entry) => entry.method === 'PATCH' && entry.path === `/api/paper_reader/folders/${id}`,
    )
  const folderPuts = () =>
    fixture.folderRequests.filter(
      (entry) => entry.method === 'PUT' && entry.path === '/api/paper_reader/folders/order',
    )
  const folderDeletes = (id) =>
    fixture.folderRequests.filter(
      (entry) => entry.method === 'DELETE' && entry.path === `/api/paper_reader/folders/${id}`,
    )
  const folderPosts = (name) =>
    fixture.folderRequests.filter(
      (entry) =>
        entry.method === 'POST' &&
        entry.path === '/api/paper_reader/folders' &&
        entry.body?.name === name,
    )
  const waitNewRequest = async (readList, before, label, status = 200) => {
    await expect.poll(() => readList().length, label + ' request').toBe(before + 1)
    const entry = readList().at(-1)
    await expect.poll(() => entry.status, label + ' status').toBe(status)
    return entry
  }
  const waitFolderPatchesSettled = async (id, expected, label) => {
    await expect.poll(() => folderPatches(id).length, label).toBe(expected)
    await expect.poll(() => folderPatches(id).every((entry) => entry.status === 200), label + ' responses').toBe(true)
  }
  const toast = (title) => page.locator('[aria-live="polite"] > div').filter({ hasText: title })
  const placeholders = (taskId, values) => {
    const paper = paperRecord(taskId)
    assert.equal(paper.folderId, values.folderId, taskId + ' folder')
    assert.equal(paper.courseId, values.courseId, taskId + ' course')
    assert.equal(paper.placementVersion, values.placementVersion, taskId + ' placement_version')
  }
  const openFolderMenu = async (folderId, name) => {
    const head = library.locator(`[data-folder-head="${folderId}"]`)
    await head.scrollIntoViewIfNeeded()
    await head.hover()
    await library.getByRole('button', { name: `More actions for ${name}`, exact: true }).click()
    const menu = page.getByRole('menu', { name: 'More actions', exact: true })
    await expect(menu).toBeVisible()
    return menu
  }
  const chooseFolderMove = async (menu, folderName) => {
    await menu.getByRole('menuitem', { name: 'Move to folder', exact: true }).hover()
    const submenu = page.getByRole('menu', { name: 'Move to folder', exact: true })
    await expect(submenu).toBeVisible()
    await submenu.getByRole('menuitemradio', { name: folderName, exact: true }).click()
    await expect(submenu).toHaveCount(0)
  }
  const rendered = '.markdown-renderer [data-mineru-block-id="p1-b1"]'

  // The new-folder icon sits at the same place on the note sidebar and the paper library.
  await open(page)
  const noteSidebar = page.locator('aside[data-onboarding="sidebar"]')
  await noteSidebar.locator('[data-row]').first().waitFor()
  const noteNewFolder = await stableBox(
    noteSidebar.locator('[data-library="note"]').getByRole('button', { name: 'New Folder', exact: true }),
  )
  await navigate(page, () => page.goto('/paper-reader?paper=' + PAPER_TASK), rendered)
  let library = page.locator('[data-library="paper"]')
  await library.locator('[data-row]').first().waitFor()
  const paperNewFolder = await stableBox(
    library.getByRole('button', { name: 'New Folder', exact: true }),
  )
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(
      Math.abs(noteNewFolder[key] - paperNewFolder[key]) <= 1,
      `New Folder ${key}: notes ${noteNewFolder[key]} papers ${paperNewFolder[key]}`,
    )
  }
  await waitRowIds(library, '[data-top]', [SMOKE_ROW, SECOND_ROW], 'initial top-level papers')
  await checkpoint('library')

  // Sort manually and create the first folder under a course filter.
  await library.getByRole('button', { name: 'Filter and search', exact: true }).click()
  const filterMenu = page.getByRole('menu', { name: 'Filter and search', exact: true })
  await expect(filterMenu).toBeVisible()
  await filterMenu.getByRole('menuitemradio', { name: 'Manual order', exact: true }).click()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('skiplec.papers.sortMode'))).toBe('manual')
  await filterMenu.getByRole('menuitemradio', { name: 'Physics 202', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(filterMenu).toHaveCount(0)
  await expect(library.locator('[data-row]')).toHaveCount(0)

  await library.getByRole('button', { name: 'New Folder', exact: true }).click()
  const readingInput = library.getByRole('textbox', { name: 'New name', exact: true })
  await expect(readingInput).toBeVisible()
  await expect(readingInput).toHaveAttribute('placeholder', 'Folder name')
  await readingInput.fill('Reading')
  const beforeReadingCreate = folderPosts('Reading').length
  await readingInput.press('Enter')
  const readingCreate = await waitNewRequest(() => folderPosts('Reading'), beforeReadingCreate, 'create Reading', 201)
  assert.match(readingCreate.body.folder_id, UUID)
  assert.equal(readingCreate.body.course_id, COURSE.id)
  const readingId = readingCreate.body.folder_id
  await expect(library.locator(folderRow(readingId))).toBeVisible()
  await expect(library.locator(`[data-folder-open]`)).toHaveCount(1)
  await expect(library.locator(folderRow(readingId))).toContainText('Reading')
  await expect(library.locator(folderRow(readingId))).toContainText(COURSE.name)

  // Back to all courses, then double Enter creates only one folder.
  await library.getByRole('button', { name: 'Filter and search', exact: true }).click()
  const allCoursesMenu = page.getByRole('menu', { name: 'Filter and search', exact: true })
  await allCoursesMenu.getByRole('menuitemradio', { name: 'All courses', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(allCoursesMenu).toHaveCount(0)
  await waitRowIds(library, '[data-top]', [SMOKE_ROW, SECOND_ROW], 'papers return with all courses')

  fixture.createDelayMs = 250
  await library.getByRole('button', { name: 'New Folder', exact: true }).click()
  const archiveInput = library.getByRole('textbox', { name: 'New name', exact: true })
  await expect(archiveInput).toBeVisible()
  await archiveInput.fill('Archive')
  const beforeArchiveCreate = folderPosts('Archive').length
  await archiveInput.press('Enter')
  await page.waitForTimeout(80)
  await archiveInput.press('Enter')
  const archiveCreate = await waitNewRequest(() => folderPosts('Archive'), beforeArchiveCreate, 'create Archive', 201)
  fixture.createDelayMs = 0
  await page.waitForTimeout(150)
  assert.equal(folderPosts('Archive').length, beforeArchiveCreate + 1, 'double Enter created one folder')
  assert.match(archiveCreate.body.folder_id, UUID)
  assert.equal(archiveCreate.body.course_id, null)
  const archiveId = archiveCreate.body.folder_id
  await expect(library.locator(folderRow(archiveId))).toBeVisible()
  await expect(library.locator(`[data-folder]`)).toHaveCount(2)

  // Double-click renames; its two click toggles settle before the rename is typed.
  const archiveOpen = library.locator(`${folderRow(archiveId)} [data-folder-open]`)
  const beforeArchiveToggles = folderPatches(archiveId).length
  await archiveOpen.dblclick()
  const renameInput = library.getByRole('textbox', { name: 'New name', exact: true })
  await expect(renameInput).toBeVisible()
  await waitFolderPatchesSettled(archiveId, beforeArchiveToggles + 2, 'double-click folder toggles')
  const toggleBodies = folderPatches(archiveId).slice(beforeArchiveToggles).map((entry) => entry.body)
  assert.deepEqual(toggleBodies, [
    { base_version: 1, is_collapsed: true },
    { base_version: 1, is_collapsed: false },
  ])
  await renameInput.fill('Archive Two')
  const beforeArchiveRename = folderPatches(archiveId).length
  await renameInput.press('Enter')
  const archiveRename = await waitNewRequest(() => folderPatches(archiveId), beforeArchiveRename, 'rename Archive')
  assert.deepEqual(archiveRename.body, { base_version: 1, name: 'Archive Two' })
  await expect(renameInput).toHaveCount(0)
  await expect(library.locator(`${folderRow(archiveId)} [data-folder-open]`)).toContainText('Archive Two')
  assert.equal(folderRecord(archiveId).version, 2)

  // Drag the whole folder row before Reading.
  const archiveHeadBoxForDrag = await boxOf(library.locator(`[data-folder-head="${archiveId}"]`))
  const readingHeadBoxForDrag = await boxOf(library.locator(`[data-folder-head="${readingId}"]`))
  const beforeFolderOrder = folderPuts().length
  await mouseDrag(
    page,
    point(archiveHeadBoxForDrag, 0.5, 0.35),
    point(readingHeadBoxForDrag, 0.25, 0.35),
  )
  const folderOrderRequest = await waitNewRequest(() => folderPuts(), beforeFolderOrder, 'folder reorder')
  assert.deepEqual(folderOrderRequest.body, {
    folders: [
      { folder_id: archiveId, base_version: 2 },
      { folder_id: readingId, base_version: 1 },
    ],
  })
  await expect.poll(() => folderIds(library)).toEqual([archiveId, readingId])
  assert.equal(folderRecord(archiveId).version, 3)
  assert.equal(folderRecord(readingId).version, 2)
  const reorderToast = toast('Saved')
  await expect(reorderToast).toBeVisible()
  await reorderToast.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(reorderToast).toHaveCount(0)

  // Delete the folder, then restore it with Undo.
  const deleteMenu = await openFolderMenu(archiveId, 'Archive Two')
  await deleteMenu.getByRole('menuitem', { name: 'Delete Folder', exact: true }).click()
  const deleteDialog = page.getByRole('dialog', { name: 'Delete Folder', exact: true })
  await expect(deleteDialog).toBeVisible()
  await expect(deleteDialog).toContainText('Its papers stay and move to the top level.')
  const beforeArchiveDelete = folderDeletes(archiveId).length
  await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click()
  const deleteRequest = await waitNewRequest(
    () => folderDeletes(archiveId),
    beforeArchiveDelete,
    'delete Archive Two',
  )
  assert.equal(deleteRequest.query.base_version, 3)
  await expect(deleteDialog).toHaveCount(0)
  await expect(library.locator(folderRow(archiveId))).toHaveCount(0)
  const trashToast = toast('Moved to Trash')
  await expect(trashToast).toBeVisible()
  await expect(trashToast).toContainText('Folder moved to Trash. You can restore it for 7 days.')
  const beforeRestore = fixture.trashRestores.length
  await trashToast.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(trashToast).toHaveCount(0)
  const restoreRequest = await waitNewRequest(() => fixture.trashRestores, beforeRestore, 'restore folder')
  assert.equal(restoreRequest.id, archiveId)
  assert.deepEqual(restoreRequest.body, {})
  await expect.poll(() => folderRecord(archiveId).trashed).toBe(false)
  await expect(library.locator(folderRow(archiveId))).toBeVisible()
  await expect.poll(() => folderIds(library)).toEqual([archiveId, readingId])

  // Reload: the folders, order and manual sort survive.
  await navigate(page, () => page.reload(), rendered)
  await library.locator('[data-folder]').first().waitFor()
  await library.locator('[data-row]').first().waitFor()
  await expect.poll(() => folderIds(library)).toEqual([archiveId, readingId])
  await expect(library.locator(`${folderRow(archiveId)} [data-folder-open]`)).toContainText('Archive Two')
  await expect(library.locator(`${folderRow(readingId)} [data-folder-open]`)).toContainText('Reading')
  await expect(library.locator(`${folderRow(readingId)} [data-folder-open]`)).toContainText(COURSE.name)
  await waitRowIds(library, '[data-top]', [SMOKE_ROW, SECOND_ROW], 'papers after reload')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('skiplec.papers.sortMode'))).toBe('manual')
  await checkpoint('reloaded')

  // A second tab renames first; this tab's stale rename conflicts and keeps the typed input.
  const other = await context.newPage()
  await navigate(other, () => other.goto('/paper-reader?paper=' + PAPER_TASK), rendered)
  const otherLibrary = other.locator('[data-library="paper"]')
  await otherLibrary.locator('[data-row]').first().waitFor()
  const otherHead = otherLibrary.locator(`[data-folder-head="${archiveId}"]`)
  await otherHead.hover()
  await otherLibrary.getByRole('button', { name: 'More actions for Archive Two', exact: true }).click()
  const otherMenu = other.getByRole('menu', { name: 'More actions', exact: true })
  await otherMenu.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  const otherInput = otherLibrary.getByRole('textbox', { name: 'New name', exact: true })
  await otherInput.fill('Archive Hub')
  const beforeOtherRename = folderPatches(archiveId).length
  await otherInput.press('Enter')
  const otherRename = await waitNewRequest(() => folderPatches(archiveId), beforeOtherRename, 'other tab rename')
  assert.deepEqual(otherRename.body, { base_version: 3, name: 'Archive Hub' })
  await expect(otherLibrary.locator(`[data-folder-open]`).filter({ hasText: 'Archive Hub' })).toBeVisible()
  assert.equal(folderRecord(archiveId).name, 'Archive Hub')
  assert.equal(folderRecord(archiveId).version, 4)

  const staleMenu = await openFolderMenu(archiveId, 'Archive Two')
  await staleMenu.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  const staleInput = library.getByRole('textbox', { name: 'New name', exact: true })
  await expect(staleInput).toHaveValue('Archive Two')
  await staleInput.fill('Archive Tab One')
  const beforeStaleRename = folderPatches(archiveId).length
  await staleInput.press('Enter')
  const staleRename = await waitNewRequest(
    () => folderPatches(archiveId),
    beforeStaleRename,
    'stale rename conflicts',
    409,
  )
  assert.deepEqual(staleRename.body, { base_version: 3, name: 'Archive Tab One' })
  const conflictAlert = library.locator(folderRow(archiveId)).getByRole('alert')
  await expect(conflictAlert).toContainText('Could not save the new name.')
  await expect(conflictAlert).toContainText('This folder was changed in another tab. The latest version is shown. Try again.')
  await expect(staleInput).toHaveValue('Archive Tab One')
  await staleInput.press('Escape')
  await expect(staleInput).toHaveCount(0)
  await expect(library.locator(`${folderRow(archiveId)} [data-folder-open]`)).toContainText('Archive Hub')
  assert.equal(folderRecord(archiveId).name, 'Archive Hub')
  assert.equal(folderRecord(archiveId).version, 4)
  await other.close()
  await page.bringToFront()
  await checkpoint('conflict')

  // Move 1: drag Smoke Paper into Reading, then undo back to top level and its original course.
  let beforeMove = fixture.moveRequests.length
  await dragRowIntoFolder(page, library, SMOKE_ROW, readingId)
  let moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeMove, 'Smoke into Reading')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: PAPER_TASK, base_version: 0, folder_id: readingId },
  ])
  const intoReadingToast = toast('Moved. The course is now Physics 202.')
  await expect(intoReadingToast).toBeVisible()
  placeholders(PAPER_TASK, { folderId: readingId, courseId: COURSE.id, placementVersion: 1 })
  await waitRowIds(library, folderRow(readingId), [SMOKE_ROW], 'Smoke inside Reading')
  let beforeUndo = fixture.moveRequests.length
  await intoReadingToast.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(intoReadingToast).toHaveCount(0)
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeUndo, 'undo Smoke into Reading')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: PAPER_TASK, base_version: 1, folder_id: null, course_id: null },
  ])
  placeholders(PAPER_TASK, { folderId: null, courseId: null, placementVersion: 2 })
  await waitRowIds(library, '[data-top]', [SMOKE_ROW, SECOND_ROW], 'Smoke restored to top level')
  await expect(library.locator(`[data-row="${SMOKE_ROW}"]`)).not.toContainText(COURSE.name)

  // Move 2: right-click Move to folder into Archive Hub (uncategorized), then undo.
  await library.locator(`[data-row="${SECOND_ROW}"] [data-row-open]`).click({ button: 'right' })
  const contextMenu = page.getByRole('menu', { name: 'More actions', exact: true })
  await expect(contextMenu).toBeVisible()
  beforeMove = fixture.moveRequests.length
  await chooseFolderMove(contextMenu, 'Archive Hub')
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeMove, 'Second into Archive Hub')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: SECOND_PAPER_TASK, base_version: 0, folder_id: archiveId },
  ])
  const archiveMoveToast = toast('Saved')
  await expect(archiveMoveToast).toBeVisible()
  placeholders(SECOND_PAPER_TASK, { folderId: archiveId, courseId: null, placementVersion: 1 })
  await waitRowIds(library, folderRow(archiveId), [SECOND_ROW], 'Second inside Archive Hub')
  beforeUndo = fixture.moveRequests.length
  await archiveMoveToast.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(archiveMoveToast).toHaveCount(0)
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeUndo, 'undo Second into Archive Hub')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: SECOND_PAPER_TASK, base_version: 1, folder_id: null, course_id: null },
  ])
  placeholders(SECOND_PAPER_TASK, { folderId: null, courseId: null, placementVersion: 2 })
  await waitRowIds(library, '[data-top]', [SMOKE_ROW, SECOND_ROW], 'Second restored to top level')
  await expect(library.locator(`[data-row="${SECOND_ROW}"]`)).not.toContainText(COURSE.name)

  // Move 3: drag Smoke Paper into Reading, drag it out beside Second Paper, then undo both.
  beforeMove = fixture.moveRequests.length
  await dragRowIntoFolder(page, library, SMOKE_ROW, readingId)
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeMove, 'Smoke into Reading again')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: PAPER_TASK, base_version: 2, folder_id: readingId },
  ])
  await expect(toast('Moved. The course is now Physics 202.')).toBeVisible()
  placeholders(PAPER_TASK, { folderId: readingId, courseId: COURSE.id, placementVersion: 3 })
  await waitRowIds(library, folderRow(readingId), [SMOKE_ROW], 'Smoke back inside Reading')

  beforeMove = fixture.moveRequests.length
  await dragRowOntoRow(page, library, SMOKE_ROW, SECOND_ROW, 'before')
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeMove, 'drag Smoke out beside Second')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: PAPER_TASK, base_version: 3, folder_id: null },
  ])
  assert.equal(Object.hasOwn(moveRequest.body.moves[0], 'course_id'), false)
  const outToast = toast('Saved')
  await expect(outToast).toBeVisible()
  placeholders(PAPER_TASK, { folderId: null, courseId: COURSE.id, placementVersion: 4 })
  await waitRowIds(library, '[data-top]', [SMOKE_ROW, SECOND_ROW], 'Smoke beside Second at top level')
  await expect(library.locator(`[data-row="${SMOKE_ROW}"]`)).toContainText(COURSE.name)
  beforeUndo = fixture.moveRequests.length
  await outToast.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(outToast).toHaveCount(0)
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeUndo, 'undo drag Smoke out')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: PAPER_TASK, base_version: 4, folder_id: readingId },
  ])
  placeholders(PAPER_TASK, { folderId: readingId, courseId: COURSE.id, placementVersion: 5 })
  await waitRowIds(library, folderRow(readingId), [SMOKE_ROW], 'Smoke restored inside Reading')
  await waitRowIds(library, '[data-top]', [SECOND_ROW], 'Second stays at top level')
  await expect(library.locator(`[data-row="${SMOKE_ROW}"]`)).toContainText(COURSE.name)

  // Move 4: drag Second Paper beside Smoke Paper inside Reading, then undo back to top level.
  beforeMove = fixture.moveRequests.length
  await dragRowOntoRow(page, library, SECOND_ROW, SMOKE_ROW, 'before')
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeMove, 'drag Second beside Smoke inside Reading')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: SECOND_PAPER_TASK, base_version: 2, folder_id: readingId },
  ])
  const besideToast = toast('Moved. The course is now Physics 202.')
  await expect(besideToast).toBeVisible()
  placeholders(SECOND_PAPER_TASK, { folderId: readingId, courseId: COURSE.id, placementVersion: 3 })
  await waitRowIds(library, folderRow(readingId), [SECOND_ROW, SMOKE_ROW], 'Second before Smoke inside Reading')
  await expect
    .poll(() => fixture.reorderRequests.at(-1)?.body.task_ids, 'reorder after drag beside row')
    .toEqual([SECOND_PAPER_TASK, PAPER_TASK])
  beforeUndo = fixture.moveRequests.length
  await besideToast.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(besideToast).toHaveCount(0)
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeUndo, 'undo drag beside row')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: SECOND_PAPER_TASK, base_version: 3, folder_id: null, course_id: null },
  ])
  placeholders(SECOND_PAPER_TASK, { folderId: null, courseId: null, placementVersion: 4 })
  await waitRowIds(library, folderRow(readingId), [SMOKE_ROW], 'Second leaves Reading on undo')
  await waitRowIds(library, '[data-top]', [SECOND_ROW], 'Second restored to top level')
  await expect(library.locator(`[data-row="${SECOND_ROW}"]`)).not.toContainText(COURSE.name)
  await expect
    .poll(() => fixture.reorderRequests.at(-1)?.body.task_ids, 'reorder after undo beside row')
    .toEqual([PAPER_TASK, SECOND_PAPER_TASK])

  // Set up both papers inside Reading for the shared move.
  beforeMove = fixture.moveRequests.length
  await dragRowIntoFolder(page, library, SECOND_ROW, readingId)
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeMove, 'Second into Reading setup')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: SECOND_PAPER_TASK, base_version: 4, folder_id: readingId },
  ])
  await expect(toast('Moved. The course is now Physics 202.')).toBeVisible()
  placeholders(SECOND_PAPER_TASK, { folderId: readingId, courseId: COURSE.id, placementVersion: 5 })
  placeholders(PAPER_TASK, { folderId: readingId, courseId: COURSE.id, placementVersion: 5 })
  await waitRowIds(library, folderRow(readingId), [SMOKE_ROW, SECOND_ROW], 'both papers inside Reading')

  // Move 5: multi-select both papers inside the folder and move them together, then undo.
  await library.locator(`[data-row="${SMOKE_ROW}"] [data-row-open]`).click({ modifiers: ['ControlOrMeta'] })
  await expect(library.getByText('1 selected', { exact: true })).toBeVisible()
  await library.locator(`[data-row="${SECOND_ROW}"] [data-row-open]`).click({ modifiers: ['Shift'] })
  await expect(library.getByText('2 selected', { exact: true })).toBeVisible()
  await expect(library.locator(`[data-row="${SMOKE_ROW}"]`).getByRole('checkbox')).toHaveAttribute('aria-checked', 'true')
  await library.getByRole('button', { name: 'Actions for selected items', exact: true }).click()
  const selectionMenu = page.getByRole('menu', { name: 'Actions for selected items', exact: true })
  await expect(selectionMenu).toBeVisible()
  beforeMove = fixture.moveRequests.length
  await chooseFolderMove(selectionMenu, 'Archive Hub')
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeMove, 'multi-select move to Archive Hub')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: PAPER_TASK, base_version: 5, folder_id: archiveId },
    { task_id: SECOND_PAPER_TASK, base_version: 5, folder_id: archiveId },
  ])
  const batchToast = toast('Moved. The paper is now uncategorized.')
  await expect(batchToast).toBeVisible()
  placeholders(PAPER_TASK, { folderId: archiveId, courseId: null, placementVersion: 6 })
  placeholders(SECOND_PAPER_TASK, { folderId: archiveId, courseId: null, placementVersion: 6 })
  await waitRowIds(library, folderRow(archiveId), [SMOKE_ROW, SECOND_ROW], 'both papers inside Archive Hub')
  await expect(library.locator(folderRow(readingId))).toContainText('Reading')
  await expect(library.getByText('2 selected', { exact: true })).toHaveCount(0)
  beforeUndo = fixture.moveRequests.length
  await batchToast.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(batchToast).toHaveCount(0)
  moveRequest = await waitNewRequest(() => fixture.moveRequests, beforeUndo, 'undo multi-select move')
  assert.deepEqual(moveRequest.body.moves, [
    { task_id: PAPER_TASK, base_version: 6, folder_id: readingId },
    { task_id: SECOND_PAPER_TASK, base_version: 6, folder_id: readingId },
  ])
  placeholders(PAPER_TASK, { folderId: readingId, courseId: COURSE.id, placementVersion: 7 })
  placeholders(SECOND_PAPER_TASK, { folderId: readingId, courseId: COURSE.id, placementVersion: 7 })
  await waitRowIds(library, folderRow(readingId), [SMOKE_ROW, SECOND_ROW], 'both papers back in Reading')
  await waitRowIds(library, folderRow(archiveId), [], 'Archive Hub is empty')
  for (const id of [SMOKE_ROW, SECOND_ROW]) {
    await expect(library.locator(`[data-row="${id}"]`)).toContainText(COURSE.name)
  }

  // Move failure: the row returns to Reading and the notice explains the failure.
  fixture.failNextMove = 500
  beforeMove = fixture.moveRequests.length
  await dragRowIntoFolder(page, library, SMOKE_ROW, archiveId)
  const failedMove = await waitNewRequest(() => fixture.moveRequests, beforeMove, 'failed move', 500)
  assert.deepEqual(failedMove.body.moves, [
    { task_id: PAPER_TASK, base_version: 7, folder_id: archiveId },
  ])
  const failureNotice = library.locator('[data-library-notice]').getByRole('alert')
  await expect(failureNotice).toContainText('Failed to move this paper.')
  await expect(failureNotice).toContainText('move failed')
  await waitRowIds(library, folderRow(readingId), [SMOKE_ROW, SECOND_ROW], 'Smoke rolled back into Reading')
  await expect(library.locator(`${folderRow(archiveId)} [data-row]`)).toHaveCount(0)
  placeholders(PAPER_TASK, { folderId: readingId, courseId: COURSE.id, placementVersion: 7 })
  await library.locator('[data-library-notice]').getByRole('button', { name: 'Dismiss', exact: true }).click()
  await expect(library.locator('[data-library-notice]')).toHaveCount(0)

  // Upload from the folder menu starts in that folder and posts folder_id.
  await showPanel(page, 'Files')
  const uploadMenu = await openFolderMenu(readingId, 'Reading')
  await uploadMenu.getByRole('menuitem', { name: 'Upload PDF here', exact: true }).click()
  const uploadDialog = page.getByRole('dialog', { name: 'Upload paper', exact: true })
  await expect(uploadDialog).toBeVisible()
  await expect(uploadDialog.getByRole('combobox', { name: 'Save to folder', exact: true })).toHaveValue(readingId)
  await uploadDialog
    .getByLabel('PDF file', { exact: true })
    .setInputFiles({ name: 'folder-upload.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\nsmoke upload\n') })
  const beforeMenuUpload = fixture.uploadRequests.length
  await uploadDialog.getByRole('button', { name: 'Upload', exact: true }).click()
  const menuUpload = await waitNewRequest(() => fixture.uploadRequests, beforeMenuUpload, 'menu upload')
  assert.equal(menuUpload.pdfName, 'folder-upload.pdf')
  assert.equal(menuUpload.displayName, 'folder-upload')
  assert.equal(menuUpload.folderId, readingId)
  assert.equal(menuUpload.courseId, null)
  assert.equal(menuUpload.hasCourseId, false)
  assert.equal(menuUpload.resolvedFolderId, readingId)
  assert.equal(menuUpload.resolvedCourseId, COURSE.id)
  await expect(uploadDialog).toHaveCount(0)
  await showPanel(page, 'Files')
  await expect(library.locator(`${folderRow(readingId)} [data-row="${uploadRow('upload-1')}"]`)).toBeVisible()
  placeholders('upload-1', { folderId: readingId, courseId: COURSE.id, placementVersion: 0 })

  // Dropping a PDF on the folder uploads into that folder with folder_id.
  const beforeDropUpload = fixture.uploadRequests.length
  await library.locator(`[data-folder-head="${readingId}"]`).evaluate((node) => {
    const data = new DataTransfer()
    data.items.add(new File(['%PDF-1.4\nsmoke drop\n'], 'dropped.pdf', { type: 'application/pdf' }))
    for (const type of ['dragenter', 'dragover', 'drop']) {
      node.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }))
    }
  })
  const dropUpload = await waitNewRequest(() => fixture.uploadRequests, beforeDropUpload, 'dropped PDF upload')
  assert.equal(dropUpload.pdfName, 'dropped.pdf')
  assert.equal(dropUpload.displayName, 'dropped')
  assert.equal(dropUpload.folderId, readingId)
  assert.equal(dropUpload.courseId, null)
  assert.equal(dropUpload.hasCourseId, false)
  assert.equal(dropUpload.resolvedFolderId, readingId)
  assert.equal(dropUpload.resolvedCourseId, COURSE.id)
  await showPanel(page, 'Files')
  await expect(library.locator(`${folderRow(readingId)} [data-row="${uploadRow('upload-2')}"]`)).toBeVisible()
  await expect(library.locator(`${folderRow(readingId)} [data-row]`)).toHaveCount(4)
  placeholders('upload-2', { folderId: readingId, courseId: COURSE.id, placementVersion: 0 })
  await checkpoint('uploads')

  // Sidebar search by folder name lists its papers and expands the collapsed folder.
  const readingOpen = library.locator(`${folderRow(readingId)} [data-folder-open]`)
  const beforeCollapse = folderPatches(readingId).length
  await readingOpen.click()
  const collapseRequest = await waitNewRequest(
    () => folderPatches(readingId),
    beforeCollapse,
    'collapse Reading',
  )
  assert.deepEqual(collapseRequest.body, { base_version: 2, is_collapsed: true })
  await expect(readingOpen).toHaveAttribute('aria-expanded', 'false')
  await expect(library.locator(`${folderRow(readingId)} [data-row]`)).toHaveCount(0)

  await library.getByRole('button', { name: 'Filter and search', exact: true }).click()
  const searchMenu = page.getByRole('menu', { name: 'Filter and search', exact: true })
  await expect(searchMenu).toBeVisible()
  const searchInput = page.getByRole('searchbox', { name: 'Search paper titles', exact: true })
  await searchInput.fill('Reading')
  await expect(readingOpen).toHaveAttribute('aria-expanded', 'true')
  await expect(library.locator(`${folderRow(readingId)} [data-row]`)).toHaveCount(4)
  for (const id of [SMOKE_ROW, SECOND_ROW, uploadRow('upload-1'), uploadRow('upload-2')]) {
    await expect(library.locator(`${folderRow(readingId)} [data-row="${id}"]`)).toBeVisible()
  }
  await expect(library.locator(folderRow(archiveId))).toHaveCount(0)
  await searchInput.press('Escape')
  await expect(searchInput).toHaveValue('')
  await expect(readingOpen).toHaveAttribute('aria-expanded', 'false')
  await expect(library.locator(`${folderRow(readingId)} [data-row]`)).toHaveCount(0)
  await expect(library.locator(folderRow(archiveId))).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(searchMenu).toHaveCount(0)
  assert.equal(folderRecord(readingId).is_collapsed, true)
  await checkpoint('search')

  // Unified search from the note page opens the paper folder deep link, expands and highlights it.
  await open(page)
  await page.keyboard.press('Control+k')
  const switcher = page.getByRole('dialog', { name: 'Quick switcher', exact: true })
  await switcher.waitFor()
  await switcher.getByRole('combobox', { name: 'Quick switcher', exact: true }).fill('reading')
  await expect
    .poll(() => fixture.searchRequests.some((entry) => entry.query === 'reading'), 'unified search request')
    .toBe(true)
  const switcherList = switcher.getByRole('listbox', { name: 'Quick switcher', exact: true })
  const folderOption = switcherList.getByRole('option').filter({ hasText: 'Reading' })
  await expect(folderOption).toBeVisible()
  await expect(folderOption).toContainText('Paper folder')
  await expect(folderOption).toContainText(COURSE.name)
  await folderOption.click()
  await page.waitForURL((url) => url.pathname === '/paper-reader')
  await page.locator(rendered).waitFor()
  library = page.locator('[data-library="paper"]')
  const revealFolder = library.locator(folderRow(readingId))
  await expect(revealFolder).toBeVisible()
  await expect(revealFolder.locator('[data-folder-open]')).toHaveAttribute('aria-expanded', 'true')
  await expect
    .poll(() => folderPatches(readingId).at(-1)?.body, 'reveal expands the collapsed folder')
    .toEqual({ base_version: 2, is_collapsed: false })
  await expect.poll(() => folderPatches(readingId).at(-1)?.status).toBe(200)
  await expect.poll(() => new URL(page.url()).searchParams.has('folder')).toBe(false)
  await expect(library.locator('[data-folder-head="' + readingId + '"]')).toHaveClass(/ring-ring/)
  await waitRowIds(
    library,
    folderRow(readingId),
    [SMOKE_ROW, SECOND_ROW, uploadRow('upload-1'), uploadRow('upload-2')],
    'manual order after reveal',
  )
  assert.equal(folderRecord(readingId).is_collapsed, false)
  assert.equal(folderRecord(readingId).version, 2)
  await checkpoint('revealed')

  // Keyboard: Alt+Down moves the row down one visible step, F2 renames the folder at the end of its name.
  await showPanel(page, 'Files')
  const smokeOpenButton = library.locator(`[data-row="${SMOKE_ROW}"] [data-row-open]`)
  await smokeOpenButton.focus()
  const beforeKeyboardReorder = fixture.reorderRequests.length
  await page.keyboard.press('Alt+ArrowDown')
  const keyboardReorder = await waitNewRequest(
    () => fixture.reorderRequests,
    beforeKeyboardReorder,
    'keyboard row move',
  )
  assert.deepEqual(keyboardReorder.body, {
    task_ids: [SECOND_PAPER_TASK, PAPER_TASK, 'upload-1', 'upload-2'],
  })
  await waitRowIds(
    library,
    folderRow(readingId),
    [SECOND_ROW, SMOKE_ROW, uploadRow('upload-1'), uploadRow('upload-2')],
    'Alt+Down moves Smoke Paper',
  )
  await expect(library.locator('[data-library-announcement]')).toHaveText('Moved Smoke Paper to position 2 of 4')
  const savedToast = toast('Saved')
  await expect(savedToast).toBeVisible()
  await savedToast.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(savedToast).toHaveCount(0)

  const archiveOpenButton = library.locator(`${folderRow(archiveId)} [data-folder-open]`)
  await archiveOpenButton.focus()
  await page.keyboard.press('F2')
  const keyboardRenameInput = library.getByRole('textbox', { name: 'New name', exact: true })
  await expect(keyboardRenameInput).toHaveValue('Archive Hub')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End')
  await page.keyboard.type(' Backlog')
  await expect(keyboardRenameInput).toHaveValue('Archive Hub Backlog')
  const beforeKeyboardRename = folderPatches(archiveId).length
  await page.keyboard.press('Enter')
  const keyboardRename = await waitNewRequest(
    () => folderPatches(archiveId),
    beforeKeyboardRename,
    'keyboard folder rename',
  )
  assert.deepEqual(keyboardRename.body, { base_version: 4, name: 'Archive Hub Backlog' })
  await expect(keyboardRenameInput).toHaveCount(0)
  await expect(archiveOpenButton).toContainText('Archive Hub Backlog')
  assert.equal(folderRecord(archiveId).name, 'Archive Hub Backlog')
  assert.equal(folderRecord(archiveId).version, 5)
  await checkpoint('keyboard')

  // 390px: the folders drawer shows both menus inside the viewport and scrolls without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 })
  const openPanels = page.getByRole('button', { name: 'Open panels', exact: true })
  await expect(openPanels).toBeVisible()
  await openPanels.click()
  const drawer = page.getByRole('dialog')
  await expect(drawer).toBeVisible()
  const mobileFiles = await showPanel(drawer, 'Files')
  const mobileLibrary = mobileFiles.locator('[data-library="paper"]')
  await expect(mobileLibrary).toBeVisible()
  await mobileLibrary.locator('[data-row]').first().waitFor()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(overflow <= 1, '390px page horizontal overflow: ' + overflow)
  for (const [label, locator] of [
    ['library', mobileLibrary],
    ['header', mobileLibrary.locator('[data-library-header="paper"]')],
    ['list', mobileLibrary.locator('[data-list]')],
    ['drawer', drawer],
  ]) {
    const metrics = await locator.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }))
    assert.ok(
      metrics.scrollWidth <= metrics.clientWidth + 1,
      `${label} horizontal overflow: ${JSON.stringify(metrics)}`,
    )
  }
  const assertInViewport = async (locator, label) => {
    const box = await locator.boundingBox()
    assert.ok(box, label + ' is laid out')
    assert.ok(
      box.x >= -1 && box.y >= -1 && box.x + box.width <= 391 && box.y + box.height <= 845,
      `${label} fits 390x844: ${JSON.stringify(box)}`,
    )
  }
  const mobileReadingHead = mobileLibrary.locator(`[data-folder-head="${readingId}"]`)
  await mobileReadingHead.scrollIntoViewIfNeeded()
  await mobileReadingHead.hover()
  await mobileLibrary.getByRole('button', { name: 'More actions for Reading', exact: true }).click()
  const mobileFolderMenu = page.getByRole('menu', { name: 'More actions', exact: true })
  await expect(mobileFolderMenu).toBeVisible()
  await assertInViewport(mobileFolderMenu, 'folder menu')
  for (const entry of ['Rename', 'Upload PDF here', 'Delete Folder']) {
    await assertInViewport(mobileFolderMenu.getByRole('menuitem', { name: entry, exact: true }), entry)
  }
  await page.keyboard.press('Escape')
  await expect(mobileFolderMenu).toHaveCount(0)

  const mobileSecondRow = mobileLibrary.locator(`[data-row="${SECOND_ROW}"]`)
  await mobileSecondRow.scrollIntoViewIfNeeded()
  await mobileSecondRow.hover()
  await mobileLibrary.getByRole('button', { name: 'More actions for Second Paper', exact: true }).click()
  const mobileRowMenu = page.getByRole('menu', { name: 'More actions', exact: true })
  await expect(mobileRowMenu).toBeVisible()
  await assertInViewport(mobileRowMenu, 'row menu')
  await assertInViewport(
    mobileRowMenu.getByRole('menuitem', { name: 'Move to folder', exact: true }),
    'Move to folder',
  )
  await page.keyboard.press('Escape')
  await expect(mobileRowMenu).toHaveCount(0)
  await checkpoint('mobile')
  await drawer.getByRole('button', { name: 'Close', exact: true }).click()
}
