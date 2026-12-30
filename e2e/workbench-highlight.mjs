import assert from 'node:assert/strict'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'
import { expect, stableBox } from './workbench-wait.mjs'

const lineStart = process.platform === 'darwin' ? 'Meta+ArrowLeft' : 'Home'
const lineEnd = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End'
const undoKey = process.platform === 'darwin' ? 'Meta+z' : 'Control+z'

const COLORS = new Set(['yellow', 'green', 'blue', 'pink', 'purple'])

function assertHighlightContext(text) {
  assert.equal(typeof text, 'string')
  assert.ok([...text].length <= 32, 'highlight context may contain at most 32 code points')
}

const overlaps = (a, b) => a.start < b.start + b.quote.length && b.start < a.start + a.quote.length

// Mirror undo_change for both fixtures. Anchor relocation is independent of a highlight edit.
export function highlightTrack(positionFields, overlaps) {
  function states(items) {
    return new Map(items.map((item) => {
      const state = { ...item }
      for (const field of positionFields) delete state[field]
      return [state.id, state]
    }))
  }

  function restore({ before, after }, current) {
    const old = states(before)
    const next = states(after)
    const now = states(current)
    const ids = new Set([...old.keys(), ...next.keys()])
    const touched = new Set([...ids].filter((id) => !isDeepStrictEqual(old.get(id), next.get(id))))
    const groups = new Set()
    for (const item of [...before, ...after]) {
      if (touched.has(item.id) && item.group_id) groups.add(item.group_id)
    }
    for (const { id, group_id } of [...after, ...current]) {
      if (!touched.has(id) && groups.has(group_id) && !isDeepStrictEqual(now.get(id), next.get(id))) return null
    }

    const additions = current.filter(({ id }) => !ids.has(id))
    const overlapsAddition = (item) => additions.some((other) => overlaps(item, other))
    const matches = (snapshot) => [...touched].every((id) => isDeepStrictEqual(now.get(id), snapshot.get(id)))
    if (matches(old)) {
      // Redrawing replaces an id, which otherwise looks like a retried undo.
      const missing = after.filter(({ id }) => touched.has(id) && !now.has(id))
      return missing.some(overlapsAddition) ? null : current
    }
    if (!matches(next)) return null

    const byId = new Map(current.map((item) => [item.id, item]))
    const restored = []
    for (const item of before) {
      const live = byId.get(item.id)
      if (!touched.has(item.id)) {
        if (live) restored.push(live)
        continue
      }
      const previous = { ...old.get(item.id) }
      const anchor = live ?? item
      for (const field of positionFields) if (field in anchor) previous[field] = anchor[field]
      if (overlapsAddition(previous)) return null
      restored.push(previous)
    }
    return restored.concat(additions)
  }

  return { states, restore }
}

const { states, restore } = highlightTrack(['start', 'prefix', 'suffix'], overlaps)

export function highlightApi(api, note) {
  const store = createHighlightApi(note)
  api(store.handle)
  return store
}

export function createHighlightApi(note) {
  const base = `/api/html_notes/task/${note.taskId}/highlights`
  const stored = []
  const creates = []
  const patches = []
  const deletes = []
  const undos = []
  const history = new Map()
  const save = (next) => {
    const group = isDeepStrictEqual(states(stored), states(next)) ? null : `undo-${history.size + 1}`
    if (group) history.set(group, structuredClone({ before: stored, after: next }))
    stored.splice(0, stored.length, ...next)
    return { highlights: stored, undo_group_id: group }
  }
  let seq = 0
  let groups = 0
  const nextId = () => `smoke-highlight-${++seq}`
  const split = (old, newStart, newEnd) => {
    const oldStart = old.start
    const oldEnd = oldStart + old.quote.length
    const pieces = []
    if (oldStart < newStart) {
      const raw = old.quote.slice(0, newStart - oldStart)
      const quote = raw.trimEnd()
      if (quote) {
        pieces.push({
          ...old,
          id: nextId(),
          quote,
          suffix: (old.quote.slice(quote.length) + old.suffix).slice(0, 32),
        })
      }
    }
    if (newEnd < oldEnd) {
      const offset = Math.max(oldStart, newEnd) - oldStart
      const raw = old.quote.slice(offset)
      const leading = raw.length - raw.trimStart().length
      const quote = raw.trimStart()
      if (quote) {
        pieces.push({
          ...old,
          id: nextId(),
          quote,
          start: oldStart + offset + leading,
          prefix: (old.prefix + old.quote.slice(0, offset + leading)).slice(-32),
        })
      }
    }
    return pieces
  }
  const handle = ({ method, path, request }) => {
    if (path === base) {
      if (method === 'GET') return { json: { highlights: stored } }
      if (method === 'POST') {
        const body = request.postDataJSON()
        assert.ok(COLORS.has(body.color), 'highlight color must be one of the five shared colors')
        const { more = [] } = body
        assert.ok(Array.isArray(more), 'more must be an array of extra passages')
        const passages = [body, ...more]
        let total = 0
        let previousEnd = 0
        // Text limits count Unicode code points, while DOM offsets use UTF-16 code units.
        for (const { quote, start, prefix = '', suffix = '' } of [...passages].sort((a, b) => a.start - b.start)) {
          assert.equal(typeof quote, 'string')
          assert.ok(quote.trim().length > 0)
          total += [...quote].length
          assert.ok(total <= 2000, 'highlight quotes may total at most 2000 characters')
          assertHighlightContext(prefix)
          assertHighlightContext(suffix)
          assert.ok(Number.isInteger(start) && start >= 0 && start <= 5_000_000)
          assert.ok(start >= previousEnd, 'highlight passages must not overlap')
          previousEnd = start + quote.length
        }
        creates.push(body)
        const groupId = passages.length > 1 ? `smoke-highlight-group-${++groups}` : null
        const createdAt = '2026-12-19T00:00:00Z'
        const created = passages.map((passage) => ({
          id: nextId(),
          color: body.color,
          quote: passage.quote,
          start: passage.start,
          prefix: passage.prefix ?? '',
          suffix: passage.suffix ?? '',
          group_id: groupId,
          revision: null,
          created_at: createdAt,
        }))
        const originalIds = stored.map((item) => item.id)
        let remaining = [...stored]
        for (const passage of created) {
          const newEnd = passage.start + passage.quote.length
          const updated = []
          for (const item of remaining) {
            if (overlaps(item, passage)) {
              updated.push(...split(item, passage.start, newEnd))
            } else {
              updated.push(item)
            }
          }
          remaining = updated
        }
        remaining.push(...created)
        const remainingIds = new Set(remaining.map((item) => item.id))
        return {
          status: 201,
          json: {
            highlight: created[0],
            ...save(remaining),
            replaced_ids: originalIds.filter((id) => !remainingIds.has(id)),
          },
        }
      }
    }
    if (path === base + '/anchors' && method === 'PATCH') {
      const body = request.postDataJSON()
      assert.ok(Array.isArray(body.updates), 'anchor batch must contain an updates array')
      const skippedIds = []
      for (const update of body.updates) {
        assert.equal(typeof update.id, 'string')
        assert.ok(Number.isInteger(update.start) && update.start >= 0)
        assertHighlightContext(update.prefix)
        assertHighlightContext(update.suffix)
        const index = stored.findIndex((item) => item.id === update.id)
        if (index < 0) {
          if (!skippedIds.includes(update.id)) skippedIds.push(update.id)
          continue
        }
        stored[index] = {
          ...stored[index],
          start: update.start,
          prefix: update.prefix,
          suffix: update.suffix,
        }
      }
      patches.push({ anchorUpdates: body.updates })
      return { json: { highlights: stored, skipped_ids: skippedIds } }
    }
    if (method === 'POST' && path === base + '/delete') {
      const { ids } = request.postDataJSON()
      assert.ok(Array.isArray(ids) && ids.length && ids.every((id) => typeof id === 'string' && id.length))
      deletes.push(ids)
      const selected = stored.filter((item) => ids.includes(item.id))
      const selectedGroups = new Set(selected.map((item) => item.group_id).filter(Boolean))
      return { json: save(stored.filter((item) => !ids.includes(item.id) && !selectedGroups.has(item.group_id))) }
    }
    if (method === 'POST' && path === base + '/undo') {
      const { group_id: group } = request.postDataJSON()
      undos.push(group)
      if (!history.has(group)) return { status: 410, json: { detail: 'This highlight change can no longer be undone' } }
      const restored = restore(history.get(group), stored)
      if (restored) save(restored)
      return { json: { highlights: stored, undone: restored !== null } }
    }
    if (path.startsWith(base + '/')) {
      const id = decodeURIComponent(path.slice(base.length + 1))
      const index = stored.findIndex((item) => item.id === id)
      if (index < 0) return { status: 404, json: { detail: 'Highlight not found' } }
      if (method === 'PATCH') {
        const body = request.postDataJSON()
        patches.push({ id, body })
        const updates = {}
        if (body.color !== undefined) {
          assert.ok(COLORS.has(body.color), 'recolor must use one of the five shared colors')
        }
        if (body.start !== undefined) {
          assert.ok(Number.isInteger(body.start) && body.start >= 0)
          updates.start = body.start
        }
        if (body.prefix !== undefined) {
          assertHighlightContext(body.prefix)
          updates.prefix = body.prefix
        }
        if (body.suffix !== undefined) {
          assertHighlightContext(body.suffix)
          updates.suffix = body.suffix
        }
        const target = stored[index]
        const revision = `revision-${patches.length}`
        const next = stored.map((item) => {
          const sameGroup = target.group_id != null && item.group_id === target.group_id
          const updated = item.id === id ? { ...item, ...updates } : item
          if (body.color && item.color !== body.color && (item.id === id || sameGroup))
            return { ...updated, color: body.color, revision }
          return updated
        })
        return { json: { highlight: next[index], ...save(next) } }
      }
    }
  }
  return { creates, patches, deletes, undos, stored, handle }
}

export async function expectHighlightDelete(page, store, ids, gesture) {
  const count = store.deletes.length
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/highlights/delete')),
    gesture(),
  ])
  assert.equal(response.status(), 200)
  assert.deepEqual(store.deletes.slice(count).map((batch) => [...batch].sort()), [[...ids].sort()])
  return response.json()
}

async function waitForNoteHighlight(page, name, text) {
  await page.waitForFunction(
    ({ name, text }) => {
      const entry = CSS.highlights.get(name)
      if (!entry) return false
      const ranges = Array.from(entry)
      return ranges.length === 1 && ranges[0].toString() === text && ranges[0].getBoundingClientRect().width > 0
    },
    { name, text },
    { timeout: 8000 },
  )
}

export default async function highlight({ page, note, api, open, reload, openReading, reloadReading, checkpoint }) {
  assert.ok(openReading && reloadReading, 'highlight scenario needs the reading-mode Vite server')
  note.content =
    '# Smoke highlight\n\nReading **alpha** target phrase.\n\nEditing beta target phrase.\n\nEquation $E=mc^2$ starts plain **bold** tail.'
  const originalContent = note.content
  const store = highlightApi(api, note)

  // Reading state: real mouse selection, toolbar palette and CSS Custom Highlight paint.
  await openReading(page)
  await page.locator('.markdown-renderer strong').filter({ hasText: 'alpha' }).dblclick()
  assert.equal(await page.evaluate(() => window.getSelection()?.toString().trim()), 'alpha')
  const readingToolbar = page.getByRole('toolbar', { name: 'Selection toolbar' })
  await readingToolbar.waitFor()
  const readingCreate = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/highlights'),
  )
  await readingToolbar.getByRole('button', { name: 'Green highlight', exact: true }).click()
  assert.equal((await readingCreate).status(), 201)
  await waitForNoteHighlight(page, 'note-highlight-green', 'alpha')
  assert.equal(store.creates.at(-1).color, 'green')
  assert.equal(store.creates.at(-1).quote, 'alpha')
  assert.ok(store.creates.at(-1).start >= 0)
  assert.equal(note.content, originalContent)
  assert.equal(note.writes.length, 0)
  await checkpoint('highlight-reading-created')

  await reloadReading(page)
  await waitForNoteHighlight(page, 'note-highlight-green', 'alpha')
  await checkpoint('highlight-reading-refreshed')

  // Recolor the reading highlight from its popover.
  await page.locator('.markdown-renderer strong').filter({ hasText: 'alpha' }).click()
  const readingPopover = page.getByRole('dialog', { name: 'Note highlight' })
  await readingPopover.waitFor()
  const readingPatch = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && response.url().includes('/highlights/'),
  )
  await readingPopover.getByRole('button', { name: 'Purple highlight', exact: true }).click()
  assert.equal((await readingPatch).status(), 200)
  await waitForNoteHighlight(page, 'note-highlight-purple', 'alpha')
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-green'))
  await checkpoint('highlight-reading-recolored')
  await page.keyboard.press('Escape')
  await readingPopover.waitFor({ state: 'hidden' })

  // Editing state: real click plus Shift+Arrow selection, then the five-color palette.
  await open(page)
  await page.locator('.tiptap[contenteditable="true"]').waitFor()
  await waitForNoteHighlight(page, 'note-highlight-purple', 'alpha')
  const betaParagraph = page.locator('.tiptap p').filter({ hasText: 'Editing beta target phrase.' })
  await betaParagraph.click()
  await page.waitForFunction(() => document.activeElement?.closest('.tiptap'))
  await page.keyboard.press(lineStart)
  for (let index = 0; index < 8; index++) await page.keyboard.press('ArrowRight')
  await page.keyboard.down('Shift')
  for (let index = 0; index < 4; index++) await page.keyboard.press('ArrowRight')
  await page.keyboard.up('Shift')
  assert.equal(await page.evaluate(() => window.getSelection()?.toString()), 'beta')
  const editingToolbar = page.getByRole('toolbar', { name: 'Selection toolbar' })
  await editingToolbar.waitFor()
  const editingCreate = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/highlights'),
  )
  await editingToolbar.getByRole('button', { name: 'Yellow highlight', exact: true }).click()
  assert.equal((await editingCreate).status(), 201)
  await waitForNoteHighlight(page, 'note-highlight-yellow', 'beta')
  assert.equal(store.creates.at(-1).color, 'yellow')
  assert.equal(store.creates.at(-1).quote, 'beta')
  assert.equal(note.content, originalContent)
  assert.equal(note.writes.length, 0)
  await checkpoint('highlight-editing-created')

  await reload(page)
  await waitForNoteHighlight(page, 'note-highlight-purple', 'alpha')
  await waitForNoteHighlight(page, 'note-highlight-yellow', 'beta')
  await checkpoint('highlight-editing-refreshed')

  // Insert text before the editing highlight and confirm it stays on the original word.
  const liveParagraph = page.locator('.tiptap p').filter({ hasText: 'Editing beta target phrase.' })
  await liveParagraph.click()
  await page.keyboard.press(lineStart)
  const save = page.waitForResponse(
    (response) => response.request().method() === 'PUT' && response.url().endsWith('/note'),
  )
  const betaHighlightId = store.stored.find((item) => item.quote === 'beta').id
  const anchorPatch = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      response.url().endsWith('/highlights/anchors') &&
      response
        .request()
        .postDataJSON()
        .updates.some((update) => update.id === betaHighlightId),
  )
  await page.keyboard.type('Prefix ')
  assert.equal((await save).status(), 200)
  assert.equal((await anchorPatch).status(), 200)
  const anchorBatch = store.patches.find((patch) =>
    patch.anchorUpdates?.some((update) => update.id === betaHighlightId),
  )
  assert.ok(anchorBatch, 'the shifted highlight must write back through the anchor batch route')
  const anchorWrite = anchorBatch.anchorUpdates.find((update) => update.id === betaHighlightId)
  assert.ok(anchorWrite)
  assert.ok(anchorWrite.start > 0)
  assert.ok(anchorWrite.prefix.endsWith('Prefix Editing '), JSON.stringify(anchorWrite))
  assert.ok(anchorWrite.suffix.startsWith(' target phrase.'))
  await page.locator('.tiptap p').filter({ hasText: 'Prefix Editing beta target phrase.' }).waitFor()
  await page.waitForFunction(
    () => {
      const entry = CSS.highlights.get('note-highlight-yellow')
      const range = entry && Array.from(entry)[0]
      if (!range || range.toString() !== 'beta') return false
      const paragraph = Array.from(document.querySelectorAll('.tiptap p')).find((element) =>
        element.textContent?.includes('Prefix Editing beta target phrase.'),
      )
      if (!paragraph) return false
      const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const index = node.data.indexOf('beta')
        if (index < 0) continue
        const expected = document.createRange()
        expected.setStart(node, index)
        expected.setEnd(node, index + 4)
        const target = expected.getBoundingClientRect()
        const painted = range.getBoundingClientRect()
        return target.width > 0 && Math.abs(target.left - painted.left) < 2 && Math.abs(target.top - painted.top) < 2
      }
      return false
    },
    undefined,
    { timeout: 8000 },
  )
  assert.ok(note.content.includes('Prefix Editing beta target phrase.'))
  assert.ok(!note.content.includes('note-highlight'))
  await checkpoint('highlight-editing-reinserted')

  // Erase the editing highlight by selecting part of the highlighted word and pressing the eraser.
  const eraseWrites = note.writes.length
  const eraseParagraph = page.locator('.tiptap p').filter({ hasText: 'Prefix Editing beta target phrase.' })
  await eraseParagraph.click()
  await page.keyboard.press(lineStart)
  for (let index = 0; index < 16; index++) await page.keyboard.press('ArrowRight')
  await page.keyboard.down('Shift')
  for (let index = 0; index < 3; index++) await page.keyboard.press('ArrowRight')
  await page.keyboard.up('Shift')
  assert.equal(await page.evaluate(() => window.getSelection()?.toString()), 'eta')
  const eraser = page.getByRole('toolbar', { name: 'Selection toolbar' }).getByRole('button', {
    name: 'Eraser',
    exact: true,
  })
  await eraser.waitFor()
  await checkpoint('highlight-editing-eraser-selected')
  await expectHighlightDelete(page, store, [betaHighlightId], () => eraser.click())
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-yellow'))
  await waitForNoteHighlight(page, 'note-highlight-purple', 'alpha')
  assert.deepEqual(
    store.stored.map((item) => item.color),
    ['purple'],
  )
  assert.ok(note.content.includes('Prefix Editing beta target phrase.'))
  assert.ok(!note.content.includes('note-highlight'))
  assert.equal(note.writes.length, eraseWrites)
  await checkpoint('highlight-editing-erased')

  await reload(page)
  await waitForNoteHighlight(page, 'note-highlight-purple', 'alpha')
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-yellow'))
  await checkpoint('highlight-editing-erased-refreshed')

  // Reading state eraser: select part of the highlighted word and press the eraser.
  await openReading(page)
  await waitForNoteHighlight(page, 'note-highlight-purple', 'alpha')
  await page.locator('.markdown-renderer strong').filter({ hasText: 'alpha' }).dblclick()
  const readingEraseToolbar = page.getByRole('toolbar', { name: 'Selection toolbar' })
  await readingEraseToolbar.waitFor()
  const readingEraseWrites = note.writes.length
  const readingEraseContent = note.content
  const readingErase = readingEraseToolbar.getByRole('button', {
    name: 'Eraser',
    exact: true,
  })
  await readingErase.waitFor()
  await checkpoint('highlight-reading-eraser-selected')
  await expectHighlightDelete(page, store, [store.stored[0].id], () => readingErase.click())
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-purple'))
  assert.equal(store.stored.length, 0)
  assert.equal(note.content, readingEraseContent)
  assert.equal(note.writes.length, readingEraseWrites)
  await checkpoint('highlight-reading-erased')

  // Highlight over an existing color: a new selection replaces the overlap atomically.
  await page.locator('.markdown-renderer strong').filter({ hasText: 'alpha' }).dblclick()
  await readingEraseToolbar.waitFor()
  const readingCreateAgain = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/highlights'),
  )
  await readingEraseToolbar.getByRole('button', { name: 'Blue highlight', exact: true }).click()
  assert.equal((await readingCreateAgain).status(), 201)
  await waitForNoteHighlight(page, 'note-highlight-blue', 'alpha')
  await page.locator('.markdown-renderer strong').filter({ hasText: 'alpha' }).dblclick()
  await readingEraseToolbar.waitFor()
  const overlappingCreate = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/highlights'),
  )
  await readingEraseToolbar.getByRole('button', { name: 'Green highlight', exact: true }).click()
  const overlappingResponse = await overlappingCreate
  assert.equal(overlappingResponse.status(), 201)
  const overlapBody = await overlappingResponse.json()
  assert.equal(overlapBody.replaced_ids.length, 1)
  await waitForNoteHighlight(page, 'note-highlight-green', 'alpha')
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-blue'))
  assert.equal(store.stored.length, 1)
  assert.equal(store.stored[0].color, 'green')
  await checkpoint('highlight-overlap-replaced')

  // Reading popover delete: remove the replacement highlight from its popover.
  await page.locator('.markdown-renderer strong').filter({ hasText: 'alpha' }).click()
  const deletePopover = page.getByRole('dialog', { name: 'Note highlight' })
  await deletePopover.waitFor()
  await expectHighlightDelete(page, store, [overlapBody.highlight.id], () =>
    deletePopover.getByRole('button', { name: 'Remove highlight', exact: true }).click(),
  )
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-green'))
  assert.equal(store.stored.length, 0)
  await checkpoint('highlight-reading-popover-deleted')

  await reloadReading(page)
  await page.waitForFunction(
    () =>
      !CSS.highlights.has('note-highlight-yellow') &&
      !CSS.highlights.has('note-highlight-purple') &&
      !CSS.highlights.has('note-highlight-blue') &&
      !CSS.highlights.has('note-highlight-green'),
  )
  await checkpoint('highlight-reading-erased-refreshed')

  // Cross-paragraph selection: the stored quote carries the rendered block newline, and a second
  // color inside it splits the old highlight around the new range without double painting.
  const selectCrossParagraph = async (startAt, endTextOffset) => {
    await page.evaluate(
      ({ startAt, endTextOffset }) => {
        const paragraphs = Array.from(document.querySelectorAll('.markdown-renderer p'))
        const first = paragraphs.find((element) => element.textContent?.includes('Reading alpha target phrase.'))
        const second = paragraphs.find((element) => element.textContent?.includes('Editing beta target phrase.'))
        if (!first || !second) throw new Error('missing cross-paragraph text')
        let startNode = first.firstChild
        let startOffset = 0
        if (startAt === 'target') {
          const walker = document.createTreeWalker(first, NodeFilter.SHOW_TEXT)
          let node = walker.nextNode()
          while (node && node.data.indexOf('target') < 0) node = walker.nextNode()
          if (!node) throw new Error('missing target text node')
          startNode = node
          startOffset = node.data.indexOf('target')
        }
        const endNode = second.firstChild
        if (!endNode || !startNode) throw new Error('missing paragraph text nodes')
        const range = document.createRange()
        range.setStart(startNode, startOffset)
        range.setEnd(endNode, endTextOffset)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
      },
      { startAt, endTextOffset },
    )
    const toolbar = page.getByRole('toolbar', { name: 'Selection toolbar' })
    await toolbar.waitFor()
  }

  await selectCrossParagraph('start', 'Prefix Editing beta'.length)
  const crossCreate = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/highlights'),
  )
  await page
    .getByRole('toolbar', { name: 'Selection toolbar' })
    .getByRole('button', { name: 'Yellow highlight', exact: true })
    .click()
  assert.equal((await crossCreate).status(), 201)
  const crossQuote = store.creates.at(-1).quote
  assert.equal(crossQuote.replace(/\n/g, ''), 'Reading alpha target phrase.Prefix Editing beta')
  assert.ok(crossQuote.includes('\n'))
  await page.waitForFunction(() => {
    const entry = CSS.highlights.get('note-highlight-yellow')
    return entry && Array.from(entry).some((range) => range.toString().includes('Reading alpha target phrase.'))
  })

  await selectCrossParagraph('target', 'Prefix Editing'.length)
  const innerCreate = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/highlights'),
  )
  await page
    .getByRole('toolbar', { name: 'Selection toolbar' })
    .getByRole('button', { name: 'Blue highlight', exact: true })
    .click()
  const innerResponse = await innerCreate
  assert.equal(innerResponse.status(), 201)
  const innerBody = await innerResponse.json()
  assert.equal(innerBody.replaced_ids.length, 1)
  const innerQuote = innerBody.highlight.quote
  assert.equal(innerQuote.replace(/\n/g, ''), 'target phrase.Prefix Editing')
  assert.ok(innerQuote.includes('\n'))
  assert.deepEqual(
    store.stored.map((item) => [item.color, item.quote]),
    [
      ['yellow', 'Reading alpha'],
      ['yellow', 'beta'],
      ['blue', innerQuote],
    ],
  )
  const waitForSplit = () =>
    page.waitForFunction(() => {
      const yellow = CSS.highlights.get('note-highlight-yellow')
      const blue = CSS.highlights.get('note-highlight-blue')
      if (!yellow || !blue) return false
      const blueRange = Array.from(blue)[0]
      const yellowRanges = Array.from(yellow)
      if (!blueRange || yellowRanges.length !== 2) return false
      if (blueRange.toString().replace(/\n/g, '') !== 'target phrase.Prefix Editing') return false
      const separate = (a, b) =>
        a.comparePoint(b.startContainer, b.startOffset) > 0 || b.comparePoint(a.startContainer, a.startOffset) > 0
      return yellowRanges.every((range) => separate(range, blueRange))
    })
  await waitForSplit()
  await checkpoint('highlight-cross-paragraph-split')

  await reloadReading(page)
  await waitForSplit()
  assert.deepEqual(
    store.stored.map((item) => [item.color, item.quote]),
    [
      ['yellow', 'Reading alpha'],
      ['yellow', 'beta'],
      ['blue', innerQuote],
    ],
  )
  await checkpoint('highlight-cross-paragraph-split-refreshed')

  // Editing state: a keyboard selection after inline math crosses from plain text into bold.
  // The selection starts immediately after the mouse click focuses ProseMirror, before its
  // focus timer settles, matching the reported rapid Shift+ArrowRight selection.
  await open(page)
  const mathParagraph = page.locator('.tiptap p').filter({ hasText: 'starts plain' })
  await mathParagraph.waitFor()
  await stableBox(mathParagraph)
  const mathPoint = await mathParagraph.evaluate((paragraph) => {
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.data.indexOf('plain')
      if (index < 0) continue
      const range = document.createRange()
      range.setStart(node, index)
      range.setEnd(node, index + 1)
      const rect = range.getBoundingClientRect()
      return { x: rect.left + 0.5, y: rect.top + rect.height / 2 }
    }
    throw new Error('missing plain text after inline math')
  })
  await page.mouse.click(mathPoint.x, mathPoint.y)
  await page.keyboard.down('Shift')
  for (let index = 0; index < 9; index++) await page.keyboard.press('ArrowRight')
  await page.keyboard.up('Shift')
  const selectionText = await page.evaluate(() =>
    (window.getSelection()?.toString() ?? '').replace(/\r\n?/g, '\n'),
  )
  assert.equal(selectionText, 'plain bol')
  const mathCreate = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/highlights'),
  )
  await page
    .getByRole('toolbar', { name: 'Selection toolbar' })
    .getByRole('button', { name: 'Pink highlight', exact: true })
    .click()
  assert.equal((await mathCreate).status(), 201)
  assert.equal(store.creates.at(-1).quote, selectionText)
  assert.equal(store.creates.at(-1).color, 'pink')
  await waitForNoteHighlight(page, 'note-highlight-pink', selectionText)
  await checkpoint('highlight-editing-cross-bold')

  await highlightUndo({ page, note, store, open, openReading, reloadReading, checkpoint })
}

async function highlightUndo({ page, note, store, open, openReading, reloadReading, checkpoint }) {
  const content =
    '# Highlight undo\n\nCompare **alpha** and **beta**.\n\ngamma is another example.\n\nThis last sentence leaves the anchors unchanged.'
  note.content = content
  note.version++
  store.stored.length = 0
  const button = (root, name) => root.getByRole('button', { name, exact: true })
  const palette = page.getByRole('toolbar', { name: 'Selection toolbar' })
  const popover = page.getByRole('dialog', { name: 'Note highlight' })
  const undoButton = button(page, 'Undo')
  const clickUndo = () => undoButton.click()
  const shortcut = () => page.keyboard.press(undoKey)
  const word = (root, text) => page.locator(root + ' strong').filter({ hasText: text })
  const alpha = word('.markdown-renderer', 'alpha')
  const beta = word('.markdown-renderer', 'beta')
  const pair = { green: 'alpha', yellow: 'beta' }

  // Each step checks both the response-backed list and visible ranges, including stale colors.
  const check = async (label, expected) => {
    const entries = Object.entries(expected).sort()
    assert.deepEqual(store.stored.map(({ color, quote }) => [color, quote]).sort(), entries, label)
    await expect.poll(() => page.evaluate(() => {
      const painted = []
      for (const [name, ranges] of CSS.highlights) {
        if (!name.startsWith('note-highlight-')) continue
        for (const range of ranges) {
          painted.push([name.slice('note-highlight-'.length), range.getBoundingClientRect().width > 0 && range.toString()])
        }
      }
      return painted.sort()
    }), label).toEqual(entries)
    await checkpoint('highlight-undo-' + label)
  }
  const change = async (method, suffix, action, status, target = page) => {
    const [response] = await Promise.all([
      target.waitForResponse((r) => r.request().method() === method && r.url().endsWith('/highlights' + suffix)),
      action(),
    ])
    assert.equal(response.status(), status)
    return response
  }
  const mark = async (color) => {
    const response = await change('POST', '', () => button(palette, color + ' highlight').click(), 201)
    await undoButton.waitFor()
    return response.json()
  }
  const undo = async (edit, action, { status = 200, undone = true } = {}) => {
    assert.ok(edit.undo_group_id)
    const response = await change('POST', '/undo', action, status)
    assert.deepEqual(response.request().postDataJSON(), { group_id: edit.undo_group_id })
    if (status === 200) assert.equal((await response.json()).undone, undone)
  }
  const erasePair = async (mode, root, action) => {
    const tools = page.getByRole('toolbar', { name: 'Note tools' })
    await button(tools, 'Highlight').click()
    const eraser = button(page, 'Eraser')
    await eraser.click()
    await expect(eraser).toHaveAttribute('aria-pressed', 'true')
    const left = await stableBox(word(root, 'alpha'))
    const right = await stableBox(word(root, 'beta'))
    const before = structuredClone(store.stored)
    const count = store.deletes.length
    await page.mouse.move(left.x + 1, left.y + left.height / 2)
    await page.mouse.down()
    await page.mouse.move(right.x + right.width - 1, right.y + right.height / 2, { steps: 12 })
    await page.waitForFunction(() => CSS.highlights.has('note-tool-selection'))
    await checkpoint('highlight-undo-' + mode + '-drag')
    const deletion = await expectHighlightDelete(page, store, before.map((item) => item.id), () => page.mouse.up())
    await undoButton.waitFor()
    await check(mode + '-erased', {})
    await undo(deletion, action)
    await check(mode + '-restored', pair)
    assert.equal(store.deletes.length - count, 1)
    assert.deepEqual(states(store.stored), states(before))
    await page.keyboard.press('Escape')
  }

  await openReading(page)
  await alpha.dblclick()
  const first = await mark('Green')
  await check('reading-added', { green: 'alpha' })
  await undo(first, clickUndo)
  await check('reading-removed', {})

  await alpha.dblclick()
  const green = await mark('Green')
  await check('reading-original', { green: 'alpha' })
  await alpha.click()
  const patch = await change('PATCH', '/' + green.highlight.id, () => button(popover, 'Purple highlight').click(), 200)
  await page.keyboard.press('Escape')
  await popover.waitFor({ state: 'hidden' })
  await check('reading-recolored', { purple: 'alpha' })
  await undo(await patch.json(), shortcut)
  await check('reading-color-restored', { green: 'alpha' })

  await alpha.dblclick()
  const replacement = await mark('Blue')
  assert.deepEqual(replacement.replaced_ids, [green.highlight.id])
  await check('reading-replaced', { blue: 'alpha' })
  await undo(replacement, shortcut)
  await check('reading-replacement-restored', { green: 'alpha' })
  assert.deepEqual(store.stored, [green.highlight])

  // The original creation is back on top of the stack. Both popover edits keep its id.
  const recoloring = await page.context().newPage()
  await openReading(recoloring)
  await waitForNoteHighlight(recoloring, 'note-highlight-green', 'alpha')
  await recoloring.locator('.markdown-renderer strong').filter({ hasText: 'alpha' }).click()
  const colors = recoloring.getByRole('dialog', { name: 'Note highlight' })
  for (const color of ['Blue', 'Green']) {
    await change('PATCH', '/' + green.highlight.id, () => button(colors, color + ' highlight').click(), 200, recoloring)
    await waitForNoteHighlight(recoloring, 'note-highlight-' + color.toLowerCase(), 'alpha')
    await checkpoint('highlight-undo-conflict-popover-' + color.toLowerCase(), recoloring)
  }
  await recoloring.close()
  await page.bringToFront()
  const conflict = page.getByText('Newer highlight changes kept', { exact: true })
  await undo(green, shortcut, { undone: false })
  await conflict.waitFor()
  await check('conflict-popover-kept', { green: 'alpha' })
  await reloadReading(page)
  await check('conflict-popover-refreshed', { green: 'alpha' })
  assert.equal(store.stored[0].id, green.highlight.id)

  await beta.dblclick()
  await mark('Yellow')
  await check('reading-pair', pair)
  await erasePair('reading', '.markdown-renderer', shortcut)
  await reloadReading(page)
  await check('reading-refreshed', pair)
  const readingPair = structuredClone(store.stored)

  await open(page)
  await check('editing-pair', pair)
  const editorText = 'Highlight undo\nCompare alpha and beta.'
  await expect.poll(() => store.stored.map(({ start, quote }) => editorText.slice(start, start + quote.length)),
    'The editor has relocated both highlights before the text undo check',
  ).toEqual(['alpha', 'beta'])
  await erasePair('editing', '.tiptap', clickUndo)
  const gamma = page.locator('.tiptap p').filter({ hasText: 'gamma' })
  await gamma.click()
  await page.keyboard.press(lineStart)
  for (let index = 0; index < 'gamma'.length; index++) await page.keyboard.press('Shift+ArrowRight')
  const pink = await mark('Pink')
  const triple = { ...pair, pink: 'gamma' }
  await check('editing-added', triple)

  const paragraph = page.locator('.tiptap p').filter({ hasText: 'This last sentence' })
  const text = await paragraph.textContent()
  const beforeTyping = structuredClone(store.stored)
  const undoCount = store.undos.length
  await paragraph.click()
  await page.keyboard.press(lineEnd)
  await page.keyboard.type(' example')
  await expect(paragraph).toHaveText(text + ' example')
  await check('editing-typed', triple)
  await expect(page.locator('.tiptap')).toBeFocused()
  await shortcut()
  await expect(paragraph).toHaveText(text)
  await check('editing-text-restored', triple)
  assert.deepEqual(store.stored, beforeTyping)
  assert.equal(store.undos.length, undoCount)
  await undo(pink, clickUndo)
  await check('editing-highlight-undone', pair)
  await expect(paragraph).toHaveText(text)
  assert.equal(note.content, content)

  await openReading(page)
  await check('conflict-original', pair)
  // The two renderers count paragraph breaks differently. Overwrite uses persisted offsets.
  await expect.poll(() => store.stored, 'Reading anchors are written back before another overlap').toEqual(readingPair)
  await alpha.click()
  await expectHighlightDelete(page, store, [green.highlight.id], () => button(popover, 'Remove highlight').click())
  await page.waitForFunction(() => !CSS.highlights.has('note-highlight-green'))
  await alpha.dblclick()
  const local = await mark('Purple')
  assert.deepEqual(local.replaced_ids, [])
  await check('conflict-local', { purple: 'alpha', yellow: 'beta' })

  const redrawing = await page.context().newPage()
  await openReading(redrawing)
  await waitForNoteHighlight(redrawing, 'note-highlight-purple', 'alpha')
  await redrawing.locator('.markdown-renderer strong').filter({ hasText: 'alpha' }).dblclick()
  const toolbar = redrawing.getByRole('toolbar', { name: 'Selection toolbar' })
  const redraw = await change('POST', '', () => button(toolbar, 'Blue highlight').click(), 201, redrawing)
  const { highlight, replaced_ids } = await redraw.json()
  assert.deepEqual(replaced_ids, [local.highlight.id])
  assert.notEqual(highlight.id, local.highlight.id)
  assert.equal(highlight.start, local.highlight.start)
  assert.equal(highlight.quote, local.highlight.quote)
  await waitForNoteHighlight(redrawing, 'note-highlight-blue', 'alpha')
  await checkpoint('highlight-undo-conflict-redrawn', redrawing)
  await redrawing.close()
  await page.bringToFront()
  await undo(local, shortcut, { undone: false })
  await conflict.waitFor()
  const newer = { blue: 'alpha', yellow: 'beta' }
  await check('conflict-kept', newer)
  await reloadReading(page)
  await check('conflict-refreshed', newer)

  await beta.dblclick()
  const retryEdit = await mark('Pink')
  const pending = { blue: 'alpha', pink: 'beta' }
  await check('retry-added', pending)
  await page.route('**/highlights/undo', (route) =>
    route.fulfill({ status: 503, json: { detail: 'Highlights are temporarily unavailable' } }), { times: 1 })
  await undo(retryEdit, clickUndo, { status: 503 })
  const retry = button(page, 'Retry')
  await page.getByText(/Failed to undo the highlight change/).waitFor()
  await retry.waitFor()
  await check('retry-failed', pending)
  await undo(retryEdit, () => retry.click())
  await retry.waitFor({ state: 'hidden' })
  await check('retry-restored', newer)
}
