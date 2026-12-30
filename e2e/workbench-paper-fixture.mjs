/**
 * Paper reader API fixture for the `paper` workbench smoke: four paragraphs rendered as
 * two paragraphs and two list items, an ordered list that is one block, an ordered list holding two blocks, a paragraph
 * with an inline formula, a figure and a table, with a translation store the scenario can inspect and steer (hold
 * requests open, fail the next one, seed cached translations) and a parse result it can replace.
 */
import { isDeepStrictEqual } from 'node:util'
import { highlightTrack } from './workbench-highlight.mjs'
import { expect } from './workbench-wait.mjs'

export const PAPER_TASK = 'paper-toolbar'
export const PAPER_TITLE = 'Smoke Paper'
export const SECOND_PAPER_TASK = 'paper-toolbar-second'
export const SECOND_PAPER_TITLE = 'Second Paper'
const PAPER_FILE = 'paper.md'

const SECOND_INTRO = 'Yeast can release energy from glucose without oxygen.'

export async function expectPaper(page, libraryTitle) {
  const content = page.getByTestId('paper-reader-markdown-content')
  const second = libraryTitle === SECOND_PAPER_TITLE
  const intro = second ? SECOND_INTRO : PAPER_TEXT['p1-b1']
  await expect(content.locator('[data-mineru-block-id="p1-b1"]'), libraryTitle + ' body').toContainText(intro)
  const heading = content.getByRole('heading')
  await expect(heading, libraryTitle + ' title').toHaveText([second ? SECOND_PAPER_TITLE : PAPER_TITLE])
  await expect(heading).toBeVisible()
}

export const PAPER_TEXT = {
  'p1-b1': 'Cellular respiration releases energy from glucose molecules.',
  'p1-b2': 'Glycolysis happens in the cytoplasm before the citric acid cycle.',
  'p1-b3': 'The mitochondrion hosts oxidative phosphorylation.',
  'p1-b4': 'Fermentation regenerates NAD when oxygen is scarce.',
}

export const LIST_BLOCK = 'p1-list'
const LIST_ITEMS = [
  'Substrate level phosphorylation makes a little ATP.',
  'The electron transport chain pumps protons outward.',
  'ATP synthase turns as the protons flow back inside.',
]

// Two layout blocks that Markdown renders as one ordered list, as a list split by a page break does.
export const SPLIT_BLOCKS = ['p1-split-a', 'p1-split-b']
const SPLIT_ITEMS = [
  'Ketone bodies feed the brain during long fasting periods.',
  'Gluconeogenesis rebuilds glucose from smaller precursors.',
  'Glycogen reserves in the liver empty within about a day.',
  'Muscle proteins supply amino acids when starvation lasts.',
]

// MinerU gives the formula as bare TeX in the layout and between dollar signs in the Markdown.
export const FORMULA_BLOCK = 'p1-formula'
const FORMULA = 'N _ { A T P } = 3 2'
export const FORMULA_TEXT = `Complete oxidation yields ${FORMULA} molecules for every glucose consumed.`

const FIGURE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="200" viewBox="0 0 480 200">
  <rect width="480" height="200" rx="16" fill="#efe3cf"/>
  <rect x="60" y="60" width="140" height="80" rx="12" fill="#ffffff" stroke="#8d6f48" stroke-width="2"/>
  <rect x="280" y="60" width="140" height="80" rx="12" fill="#ffffff" stroke="#8d6f48" stroke-width="2"/>
  <path d="M200 100 H280" stroke="#8d6f48" stroke-width="3"/>
</svg>`

const listBlock = {
  id: LIST_BLOCK,
  pageIndex: 0,
  type: 'list',
  bbox: [40, 320, 540, 336],
  text: LIST_ITEMS.join(' '),
  markdown: LIST_ITEMS.map((item, index) => `${index + 1}. ${item}`).join('\n'),
  isTranslatableText: true,
}

// The `)` delimiter starts the split blocks' ordered lists; blank lines make the items loose.
const splitBlocks = SPLIT_BLOCKS.map((id, index) => {
  const items = SPLIT_ITEMS.slice(index * 2, index * 2 + 2)
  return {
    ...listBlock,
    id,
    bbox: [40, 720 + index * 20, 540, 736 + index * 20],
    text: items.join(' '),
    markdown: items.map((item, offset) => `${index * 2 + offset + 1}) ${item}`).join('\n\n'),
  }
})

const formulaBlock = {
  ...listBlock,
  id: FORMULA_BLOCK,
  type: 'text',
  bbox: [40, 762, 540, 778],
  text: FORMULA_TEXT,
  markdown: FORMULA_TEXT.replace(FORMULA, `$${FORMULA}$`),
  mathSpans: [{ type: 'inline_equation', text: FORMULA }],
  // Ten translation targets make the stopped full text read 10%, the width the 320px header is checked with.
  isTranslatableText: false,
}

/** The Markdown the backend `build_markdown_from_mineru` writes for a paper's layout blocks. */
export function buildPaperMarkdown(title, blocks) {
  const lines = [`# ${title}`, '']
  const pageIndexes = [...new Set(blocks.map((block) => block.pageIndex))].sort((a, b) => a - b)
  for (const pageIndex of pageIndexes) {
    lines.push(`<!-- page ${pageIndex + 1} -->`, '')
    for (const block of blocks) {
      if (block.pageIndex !== pageIndex) continue
      const text = String(block.text ?? '').split(/\s+/).filter(Boolean).join(' ')
      if (!text || block.type === 'image' || block.type === 'table') continue
      lines.push(text, '')
    }
  }
  return lines.join('\n').trim() + '\n'
}

function paperBlocks({ second = false, reparsed = {} } = {}) {
  const textBlocks = Object.entries(PAPER_TEXT).map(([id, original], index) => {
    const text = reparsed[id] ?? (second && id === 'p1-b1' ? SECOND_INTRO : original)
    const listPrefix = id === 'p1-b3' || id === 'p1-b4' ? '- ' : undefined
    return {
      id,
      pageIndex: 0,
      type: 'text',
      bbox: [40, 80 + index * 60, 540, 120 + index * 60],
      text,
      ...(listPrefix ? { markdown: listPrefix + text } : {}),
      isTranslatableText: true,
    }
  })
  return [...textBlocks, listBlock, ...splitBlocks, formulaBlock, figureBlock, tableBlock]
}

const figureBlock = {
  id: 'p1-fig1',
  pageIndex: 0,
  type: 'image',
  bbox: [80, 340, 560, 540],
  text: 'Figure 1: Energy pathway',
  imagePath: 'images/figure.svg',
  isTranslatableText: false,
}

const tableBlock = {
  id: 'p1-table1',
  pageIndex: 0,
  type: 'table',
  bbox: [80, 560, 560, 700],
  text: 'Energy yield by stage',
  html:
    '<table><thead><tr><th>Pathway stage</th><th>Net yield of the stage</th></tr></thead><tbody>' +
    '<tr><td>Glycolysis in the cytoplasm</td><td>two molecules, net</td></tr></tbody></table>',
  isTranslatableText: false,
}

export const TABLE_BLOCK = tableBlock.id
/** The text table offsets count in: the caption, then the visible characters of the cells. */
export const TABLE_SOURCE = tableBlock.text + tableBlock.html.replace(/<[^>]+>|\s+/g, '')

function emptyWorkspace() {
  return { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } }
}

// A block's translation follows its source. Intermediate blocks contribute their entire text.
function intervals({ anchor: { start, end }, blockIds }) {
  const blocks = new Set([...blockIds, start.blockId, end.blockId])
  return new Map(
    [...blocks].map((id) => [
      id,
      [
        id === start.blockId ? start : { part: 'source', offset: 0 },
        id === end.blockId ? end : { part: 'translation', offset: Infinity },
      ],
    ]),
  )
}

function overlaps(left, right) {
  if (!left.color || !right.color || !left.anchor || !right.anchor) return false
  const earlier = (a, b) => (a.part === b.part ? a.offset < b.offset : a.part === 'source')
  const other = intervals(right)
  for (const [id, [start, end]] of intervals(left)) {
    const pair = other.get(id)
    if (pair && earlier(start, pair[1]) && earlier(pair[0], end)) return true
  }
  return false
}

const { states, restore: undoAnnotations } = highlightTrack(['anchor', 'blockIds'], overlaps)

function createPaper() {
  return {
    workspace: emptyWorkspace(),
    version: 0,
    /** Upload time the paper list and workspace calls report; a different one means a reupload. */
    createdAt: '2026-01-01T00:00:00Z',
    /** Status returned instead of a stored workspace while set (for example 503). */
    readStatus: null,
    /** Promise, or function of task id, that keeps workspace reads open until it settles. */
    readHold: null,
    /** Status returned instead of saving while set (for example 503); version and workspace stay unchanged. */
    saveStatus: null,
    undoStatus: null,
    undoGroups: new Map(),
  }
}

export const translationOf = (id) => '译文 ' + id
export const retranslationOf = (id) => '重译 ' + id

export function paperFixture(api, { seed = [], secondPaper = false, pageHeight = 800 } = {}) {
  const first = createPaper()
  const second = createPaper()
  const papers = { [PAPER_TASK]: first, ...(secondPaper ? { [SECOND_PAPER_TASK]: second } : {}) }
  const state = {
    translations: Object.fromEntries(seed.map((id) => [id, translationOf(id)])),
    /** Block ids of every generate and retranslate request, in arrival order. */
    requests: [],
    /** `{ status, detail }` answered to the next model call. */
    failNext: null,
    /** Reasons rejected blocks are answered with as a 200 `failures` on generate calls. */
    generateFailures: {},
    /** A promise keeps model calls open until it settles; a function picks one per call's block ids. */
    hold: null,
    /** New paragraph texts by block id, as a parse result with the same block ids would bring. */
    reparsed: {},
    /** Per-paper workspace, version, undo history and request controls. */
    papers,
    /** Every lens save request in arrival order: `{ taskId, baseVersion, paperCreatedAt, groupId, workspace, status }`. */
    saveRequests: [],
    get workspace() {
      return first.workspace
    },
    set workspace(workspace) {
      first.workspace = workspace
    },
    get version() {
      return first.version
    },
    set version(version) {
      first.version = version
    },
  }

  async function modelCall(kind, blocks, reply, taskId = PAPER_TASK) {
    const ids = blocks.map((block) => block.id)
    state.requests.push({ kind, ids })
    const failure = state.failNext
    state.failNext = null
    const failures =
      kind === 'generate'
        ? Object.fromEntries(
            ids.filter((id) => id in state.generateFailures).map((id) => [id, state.generateFailures[id]]),
          )
        : {}
    await (typeof state.hold === 'function' ? state.hold(ids) : state.hold)
    if (failure) return { status: failure.status, json: { detail: failure.detail } }
    const accepted = blocks.filter((block) => !(block.id in failures))
    const translations = Object.fromEntries(accepted.map((block) => [block.id, reply(block.id)]))
    Object.assign(state.translations, translations)
    return {
      json: {
        task_id: taskId,
        file_name: PAPER_FILE,
        target_language: 'zh-CN',
        translations,
        ...(Object.keys(failures).length > 0 ? { failures } : {}),
      },
    }
  }

  api(async ({ method, path, request }) => {
    if (method === 'GET' && path === '/api/search') return { json: { query: '', limit: 20, groups: [] } }
    if (method === 'GET' && path === '/api/paper_reader/list') {
      const list = [
        {
          task_id: PAPER_TASK,
          file_name: PAPER_FILE,
          display_name: PAPER_TITLE,
          mtime: 1,
          created_at: first.createdAt,
          course_id: null,
        },
      ]
      if (secondPaper) {
        list.push({
          task_id: SECOND_PAPER_TASK,
          file_name: PAPER_FILE,
          display_name: SECOND_PAPER_TITLE,
          mtime: 1,
          created_at: second.createdAt,
          course_id: null,
        })
      }
      return { json: list }
    }
    for (const taskId of Object.keys(papers)) {
      const paper = papers[taskId]
      const second = taskId === SECOND_PAPER_TASK
      const blocks = paperBlocks({ second, reparsed: state.reparsed })
      const base = `/api/paper_reader/task/${taskId}`
      if (method === 'GET' && path === `${base}/markdown/${PAPER_FILE}`) {
        const body = buildPaperMarkdown(second ? SECOND_PAPER_TITLE : PAPER_TITLE, blocks)
        return { contentType: 'text/markdown', body }
      }
      if (method === 'GET' && path === `${base}/file/images/figure.svg`) {
        return { contentType: 'image/svg+xml', body: FIGURE_SVG }
      }
      if (method === 'GET' && path === `${base}/pdf-manifest`) return { json: {} }
      if (method === 'GET' && path === `${base}/mineru-layout`) {
        return {
          json: {
            pages: [{ pageIndex: 0, width: 600, height: pageHeight, blocks }],
            source_file: null,
          },
        }
      }
      if (method === 'GET' && path === `${base}/translations`) {
        return {
          json: {
            task_id: taskId,
            file_name: PAPER_FILE,
            target_language: 'zh-CN',
            translations: state.translations,
          },
        }
      }
      const lens = () => ({
        task_id: taskId,
        version: paper.version,
        workspace: paper.workspace,
        paper_created_at: paper.createdAt,
      })
      if (method === 'GET' && path === `${base}/lens-workspace`) {
        const hold = typeof paper.readHold === 'function' ? paper.readHold(taskId) : paper.readHold
        if (hold) await hold
        if (paper.readStatus !== null) {
          return { status: paper.readStatus, json: { detail: 'Lens workspace storage unavailable' } }
        }
        return { json: lens() }
      }
      if (method === 'PUT' && path === `${base}/lens-workspace`) {
        const body = request.postDataJSON()
        const saveRequest = {
          taskId,
          baseVersion: body.base_version,
          groupId: body.undo_group_id,
          paperCreatedAt: body.paper_created_at,
          workspace: structuredClone(body.workspace),
          status: null,
        }
        state.saveRequests.push(saveRequest)
        if (paper.saveStatus !== null) {
          saveRequest.status = paper.saveStatus
          return { status: paper.saveStatus, json: { detail: 'Lens workspace storage unavailable' } }
        }
        if (body.paper_created_at !== paper.createdAt) {
          saveRequest.status = 409
          return {
            status: 409,
            json: { detail: { reason: 'paper_replaced', current_version: paper.version } },
          }
        }
        if (body.base_version !== paper.version) {
          saveRequest.status = 409
          return {
            status: 409,
            json: { detail: { reason: 'version_conflict', current_version: paper.version } },
          }
        }
        const before = paper.workspace.annotations
        const after = body.workspace.annotations
        if (saveRequest.groupId && !isDeepStrictEqual(states(before), states(after))) {
          const group = paper.undoGroups.get(saveRequest.groupId)
          paper.undoGroups.set(saveRequest.groupId, structuredClone({ before: group?.before ?? before, after }))
        }
        paper.workspace = body.workspace
        paper.version += 1
        saveRequest.status = 200
        return { json: lens() }
      }
      if (method === 'POST' && path === `${base}/lens-workspace/undo`) {
        const body = request.postDataJSON()
        if (paper.undoStatus !== null) {
          return { status: paper.undoStatus, json: { detail: 'Lens workspace storage unavailable' } }
        }
        if (body.paper_created_at !== paper.createdAt) {
          return { status: 409, json: { detail: { reason: 'paper_replaced', current_version: paper.version } } }
        }
        const group = paper.undoGroups.get(body.undo_group_id)
        if (!group) return { status: 410, json: { detail: 'This highlight change can no longer be undone' } }
        const annotations = undoAnnotations(group, paper.workspace.annotations)
        if (annotations && annotations !== paper.workspace.annotations) {
          paper.workspace = { ...paper.workspace, annotations }
          paper.version += 1
        }
        return { json: { ...lens(), undone: annotations !== null } }
      }
      if (method === 'POST' && path === `${base}/translations/generate`) {
        return modelCall('generate', request.postDataJSON().blocks, translationOf, taskId)
      }
      if (method === 'POST' && path === `${base}/translations/retranslate`) {
        return modelCall('retranslate', [request.postDataJSON().block], retranslationOf, taskId)
      }
    }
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
  })
  return state
}
