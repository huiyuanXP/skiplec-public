/**
 * Reads the face the browser actually picked for Chinese, Japanese and Korean text. A computed `font-family` lists
 * candidates; only the platform fonts of a text node tell which glyph forms the reader sees.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { applyNoteSave, createNote, workbenchResponse } from './workbench-fixture.mjs'
import { PAPER_TASK, paperFixture } from './workbench-paper-fixture.mjs'
import { expect, openOutline } from './workbench-wait.mjs'

const SHOTS = process.env.FONTS_SHOTS
async function shot(name, target) {
  if (!SHOTS) return
  await mkdir(SHOTS, { recursive: true })
  const file = path.join(SHOTS, name + '.png')
  await target.screenshot({ path: file })
  console.log('screenshot: ' + file)
}

/** System faces by language on Linux, macOS and Windows. "Hiragino Sans GB" is a Simplified Chinese face. */
const SYSTEM = {
  ja: /^Osaka|CJK JP|^Noto (Sans|Serif) JP|^Hiragino (Sans(?! GB)|Kaku Gothic|Maru Gothic|Mincho)|^Yu ?(Gothic|Mincho)|^Meiryo|^MS P?(Gothic|Mincho)|Source Han (Sans|Serif) JP/,
  ko: /CJK KR|^Noto (Sans|Serif) KR|^Apple SD Gothic Neo|^Apple ?Myungjo|^Malgun Gothic|^Batang/,
  'zh-TW': /CJK TC|^Noto (Sans|Serif) TC|^(PingFang|Songti) TC|^Microsoft JhengHei|^P?MingLiU/,
}
/** Every installed face that can draw Han characters, so a partial fallback from the bundled faces is seen too. */
const SYSTEM_CJK =
  /CJK|^(Osaka|PingFang|Hiragino|Heiti|Songti|STSong|STHeiti|Yu ?Gothic|Yu ?Mincho|Meiryo|Microsoft (YaHei|JhengHei)|SimSun|PMingLiU|WenQuanYi|Apple SD Gothic|Apple ?Myungjo|Malgun|Batang)|Source Han|Droid Sans Fallback|^Noto (Sans|Serif) (JP|KR|TC|HK|SC)/
/** The webfonts shipped with the app, by the style a passage asks for. */
const BUNDLED = {
  sc: /^Noto (Sans|Serif) SC\b/,
  sans: /^Noto Sans SC\b/,
  serif: /^Noto Serif SC\b/,
}
const HAN = '\\p{Script=Han}'
const EAST_ASIAN = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]'

const ZH = JSON.parse(readFileSync(new URL('../frontend/public/locales/zh/translation.json', import.meta.url), 'utf8'))

/**
 * Every Chinese string of the interface, so a label added later is checked without naming it here. Note and paper
 * texts of this scenario are worded unlike any of them.
 */
const INTERFACE_TEXTS = Object.values(ZH)
  .filter((text) => new RegExp(HAN, 'u').test(text) && !text.includes('{{'))
  .map((text) => text.trim())

/** Glyph forms of these differ the most between Simplified Chinese and Japanese. */
const SHAPES = '直骨关海复起角令刃每次'

const QUOTED_JAPANESE = '在日语中，「ありがとう」用来表示感谢，常见于日常对话。'
const CHINESE_NOTE = [
  '# 字形检查笔记',
  '## 二级标题：直骨关海',
  `正文段落：${SHAPES}。**加粗文字：复起角令**，行内代码 \`变量名称\`。`,
  QUOTED_JAPANESE,
  '- 列表第一项：刃每次\n- 列表第二项：**关海复起**',
  '| 表头名称 | 表头说明 |\n| --- | --- |\n| 单元内容 | 直接骨骼 |',
  '公式 $E = mc^2 \\quad \\text{中文说明}$ 写在句中。',
  '```mermaid\nflowchart LR\n  A[起点节点] --> B[终点节点]\n```',
  '```python\n# 代码注释：每次复核\nvalue = 1\n```',
].join('\n\n')

const JAPANESE_PARAGRAPH = 'これは日本語の段落です。直と骨と海の字形をたしかめます。'
const CHINESE_PARAGRAPH = `这是中文笔记：${SHAPES}。`
const INSERTED_ANSWER = `这是中文解释：${SHAPES}。`
const KNOWLEDGE_CHINESE = '中文定义：直骨关海'
const KNOWLEDGE_JAPANESE = 'これは日本語で直と骨と海の字形です。'
const BLOCK_NOTE = `中文块笔记：${SHAPES}。`
const JAPANESE_NOTE = [
  '# 日本語のノート',
  '## かくにんする字形',
  JAPANESE_PARAGRAPH,
  CHINESE_PARAGRAPH,
  `<details data-chat-insert open>\n<summary>来自聊天</summary>\n\n${INSERTED_ANSWER}\n\n</details>`,
  'ひらがなとカタカナをまぜた、**太字のぶんしょう**です。',
].join('\n\n')
const KOREAN_NOTE = '# 한국어 노트\n\n한글로 쓴 문단에는 漢字 直骨海 도 함께 나옵니다.'
const TRADITIONAL_NOTE = '# 繁體筆記\n\n我們說來會學國對，這裡沒關點發經應實與從樣體：直骨海。'

/** An edit inside the quotes splits this Chinese sentence into runs, one of them with more kana than Chinese. */
const greeting = (word) => `小海每天用「${word}」跟老师打招呼，老师也会向小海问好。`
const PROPOSAL = {
  id: 'fonts-proposal',
  operation: 'note.apply_edit',
  target_title: null,
  input: {},
  diff: [
    '--- current',
    '+++ proposed',
    '@@ -1 +1,2 @@',
    '-old line',
    '+' + CHINESE_PARAGRAPH,
    '+' + JAPANESE_PARAGRAPH,
  ].join('\n'),
  status: 'pending',
  writer_type: 'token',
  writer_id: 'token:fonts',
  writer_label: 'Research assistant',
  created_at: '2026-01-01T00:00:00Z',
  decided_at: null,
  result: null,
  error: null,
}

/** Enough kana to outweigh the English lists of the paper fixture, so the whole paper reads as Japanese. */
const JAPANESE_PAPER = {
  'p1-b1': 'これは日本語の論文です。細胞呼吸はぶどう糖からエネルギーをとりだします。',
  'p1-b2': 'かいとうけいはくえん酸回路のまえに、さいぼうしつの中ですすみます。',
  'p1-b3': 'ミトコンドリアでは、さんかてきりんさんかがおこなわれています。',
  'p1-b4': 'さんそがたりないときは、はっこうによって補酵素がふたたびつくられます。',
}

const HTML_NOTE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <style>body { font-family: Inter, system-ui, sans-serif; }</style>
  </head>
  <body>
    <h1>旧版网页笔记</h1>
    <p>网页笔记正文：${SHAPES}。</p>
  </body>
</html>`

const JAPANESE_LABEL = '骨と海のかんけい'
const CHINESE_LABEL = '处理器访问快表'
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120" data-layout="concept-map">' +
  '<rect x="60" y="20" width="200" height="80" fill="none" stroke="currentColor"/>' +
  `<text x="160" y="50" text-anchor="middle" font-size="20" font-family="sans-serif">${CHINESE_LABEL}</text>` +
  `<text x="160" y="84" text-anchor="middle" font-size="20" font-family="sans-serif">${JAPANESE_LABEL}</text></svg>`

const EXPLANATION = {
  mode: 'draw',
  summary: '卡片讲解：快表缓存最近的页面翻译。',
  diagram: { title: '地址转换示意', alt: '处理器到快表', svg },
  steps: [],
  model: 'smoke-model',
  created_at: '2026-01-01T00:00:00Z',
  stale: false,
}

const PAPER_TRANSLATION = `论文译文：细胞呼吸从葡萄糖中释放能量，${SHAPES}。`
const CHAT_TITLE = '字形对话'
const QUESTION = '请解释一下直和骨的字形。'
const CHINESE_LINES = ['请解释这个标题里的骨字。', '请帮我翻译下面这句日语。']
const JAPANESE_LINES = ['人体の骨格構造と関節運動', 'これは何の骨ですか？']
const MIXED_QUESTIONS = CHINESE_LINES.map((line, index) => [line, JAPANESE_LINES[index]].join('\n\n'))
const CHINESE_ANSWER = `这是中文回答：${SHAPES}。`
const ANSWER = [JAPANESE_PARAGRAPH, CHINESE_ANSWER, `对话回复：**加粗结论**，${SHAPES}。`].join('\n\n')

/**
 * The woff2 bytes of the first open of the Chinese note with its diagram and study card: 1.55 MB measured in 26 files,
 * most of it unicode-range slices of the two Chinese faces, plus half again for changes of the note and the interface.
 */
const FIRST_OPEN_FONT_BYTES = 2_300_000

/**
 * Text nodes under `within` that hold characters of `pattern` and are laid out, in the page or in one of its frames.
 * `only` and `exclude` select or omit exact passages that share a container with another language.
 */
function textNodes({ frame, within, skip, only, exclude, pattern }) {
  const doc = frame ? document.querySelector(frame)?.contentDocument : document
  if (!doc) return []
  const wanted = new RegExp(pattern, 'u')
  const listed = only && new Set(only)
  const found = new Set()
  for (const root of doc.querySelectorAll(within)) {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node.parentElement
      // KaTeX keeps a MathML copy of each formula for screen readers, clipped away from sight.
      if (!wanted.test(node.data) || !element || element.closest('script, style, title, noscript, .katex-mathml'))
        continue
      if (skip && element.closest(skip)) continue
      if (listed && !listed.has(node.data.trim())) continue
      if (exclude?.includes(node.data.trim())) continue
      if (element.ownerDocument.defaultView.getComputedStyle(element).visibility !== 'visible') continue
      const range = doc.createRange()
      range.selectNodeContents(node)
      // A screen-reader-only label is clipped to one pixel: no reader sees its glyphs.
      if (Array.from(range.getClientRects()).some((box) => box.width > 2 && box.height > 2)) found.add(node)
    }
  }
  return Array.from(found)
}

const sessions = new WeakMap()

async function inspector(page) {
  let session = sessions.get(page)
  if (!session) {
    session = await page.context().newCDPSession(page)
    await session.send('DOM.enable')
    await session.send('CSS.enable')
    sessions.set(page, session)
  }
  return session
}

/** A textarea draws its value in the browser's shadow tree. The light DOM holds its initial value. */
async function textareaFonts(session, documentId, selector) {
  const { nodeId } = await session.send('DOM.querySelector', { nodeId: documentId, selector })
  if (!nodeId) return []
  const { node } = await session.send('DOM.describeNode', { nodeId, depth: -1, pierce: true })
  const collect = (node) => (node.nodeType === 3 ? [node] : (node.children ?? []).flatMap(collect))
  const nodes = (node.shadowRoots ?? []).filter((root) => root.shadowRootType === 'user-agent').flatMap(collect)
  if (!nodes.length) return []
  const { nodeIds } = await session.send('DOM.pushNodesByBackendIdsToFrontend', {
    backendNodeIds: nodes.map((text) => text.backendNodeId),
  })
  return Promise.all(
    nodes.map(async ({ nodeValue: text }, index) => {
      const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId: nodeIds[index] })
      return { text, fonts }
    }),
  )
}

/** Each matching text node with the platform fonts that drew it. */
async function platformFonts(page, query) {
  const session = await inspector(page)
  const objectGroup = 'fonts'
  const { root } = await session.send('DOM.getDocument', { depth: 0 })
  if (query.textarea) return textareaFonts(session, root.nodeId, query.textarea)
  try {
    const { result } = await session.send('Runtime.evaluate', {
      expression: `(${textNodes})(${JSON.stringify(query)})`,
      objectGroup,
    })
    const { result: properties } = await session.send('Runtime.getProperties', {
      objectId: result.objectId,
      ownProperties: true,
    })
    return await Promise.all(
      properties
        .filter((property) => /^\d+$/.test(property.name))
        .map(async ({ value: { objectId } }) => {
          const [{ result: text }, { nodeId }] = await Promise.all([
            session.send('Runtime.callFunctionOn', {
              objectId,
              functionDeclaration: 'function () { return this.data }',
              returnByValue: true,
            }),
            session.send('DOM.requestNode', { objectId }),
          ])
          const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId })
          return { text: text.value, fonts }
        }),
    )
  } finally {
    await session.send('Runtime.releaseObjectGroup', { objectGroup })
  }
}

const glyphs = (fonts) => fonts.reduce((sum, font) => sum + font.glyphCount, 0)

/**
 * What is wrong with the fonts of the matching text. `face` is 'sc', 'sans' or 'serif' for the bundled Simplified
 * Chinese faces, or the language tag of the system face for Japanese, Korean or Traditional Chinese.
 * `ui` checks the interface's own strings and leaves the surrounding content alone.
 */
async function fontProblems(
  page,
  { face, texts, frame, within = 'body', skip, ui, only = ui ? INTERFACE_TEXTS : undefined, exclude, textarea },
) {
  const bundled = BUNDLED[face]
  const pattern = bundled ? HAN : EAST_ASIAN
  const nodes = await platformFonts(page, { frame, within, skip, only, exclude, textarea, pattern })
  const problems = texts
    .filter((text) => !nodes.some((node) => node.text.includes(text)))
    .map((text) => 'no text on screen: ' + text)
  for (const { text, fonts } of nodes) {
    // A node rewritten since it was collected has nothing left to check; the next poll reads its new text.
    const needed = text.match(new RegExp(pattern, 'gu'))?.length
    if (!needed) continue
    const own = fonts.filter((font) =>
      bundled ? font.isCustomFont && bundled.test(font.familyName) : SYSTEM[face].test(font.familyName),
    )
    const stray = fonts.some(
      (font) => !own.includes(font) && (font.isCustomFont ? BUNDLED.sc : SYSTEM_CJK).test(font.familyName),
    )
    if (glyphs(own) < needed || stray) {
      const used = fonts.map((font) => `${font.familyName}${font.isCustomFont ? ' (web)' : ''} ×${font.glyphCount}`)
      problems.push(`${JSON.stringify(text.slice(0, 40))}: ${used.join(', ')}`)
    }
  }
  return problems
}

/** Retries while webfonts swap in and lazy content arrives, then returns every passage still in the wrong face. */
async function wrongFonts(page, rules) {
  let problems = []
  await expect
    .poll(async () => {
      const found = []
      // A node that leaves the page between two protocol calls fails this round only.
      for (const rule of rules) {
        found.push(...(await fontProblems(page, rule).catch((error) => [error.message])))
      }
      problems = found
      return found
    })
    .toEqual([])
    .catch((error) => {
      if (!problems.length) throw error
    })
  return problems
}

/** Bold text and headings whose weight the loaded face of their family does not cover are drawn with synthetic bold. */
function syntheticBold(page) {
  return page
    .locator('.markdown-renderer, .tiptap')
    .first()
    .evaluate((root) =>
      Array.from(root.querySelectorAll('h1, h2, h3, strong, th'))
        .filter((element) => !element.closest('[data-note-overlay]'))
        .flatMap((element) => {
          const { fontFamily, fontWeight } = getComputedStyle(element)
          const family = /Noto (Sans|Serif) SC Variable/.exec(fontFamily)?.[0]
          const covered = Array.from(document.fonts).some((face) => {
            const [low, high = low] = face.weight.split(' ').map(Number)
            return (
              face.status === 'loaded' &&
              face.family.replace(/["']/g, '') === family &&
              low <= Number(fontWeight) &&
              Number(fontWeight) <= high
            )
          })
          return covered ? [] : [`${element.localName} ${fontWeight} ${family ?? fontFamily}`]
        }),
    )
}

/** The API of the other notes, the legacy HTML note, the study card and the chat. */
function fontsApi(api, { note, others, legacy, proposals }) {
  const conversation = {
    id: 'fonts-chat',
    title: CHAT_TITLE,
    model: 'smoke-model',
    provider: 'smoke',
    note_id: note.taskId,
    date: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }
  const messages = [
    { id: 'm1', role: 'user', content: QUESTION, timestamp: conversation.date },
    { id: 'm2', role: 'assistant', content: ANSWER, parent_id: 'm1', timestamp: conversation.date },
    { id: 'm3', role: 'user', content: MIXED_QUESTIONS[0], parent_id: 'm2', timestamp: conversation.date },
    { id: 'm4', role: 'assistant', content: '骨是人体的支架。', parent_id: 'm3', timestamp: conversation.date },
    { id: 'm5', role: 'user', content: MIXED_QUESTIONS[1], parent_id: 'm4', timestamp: conversation.date },
  ]
  api((input) => {
    const { method, path, url } = input
    // Reading progress and saves of the other notes go to the shared fixture with the note they name.
    const entry = [...others, legacy].find((candidate) => path.split('/').includes(candidate.taskId))
    if (method !== 'GET') return entry && workbenchResponse(entry, input)
    if (path === '/api/proposals') return { json: proposals }
    if (path === '/api/search') return { json: { query: url.searchParams.get('q'), limit: 5, groups: [] } }
    if (path === '/api/knowledge/points') {
      const point = {
        id: 'fonts-knowledge',
        term: CHINESE_LABEL,
        kind: 'concept',
        definition_excerpt: `${KNOWLEDGE_CHINESE}\n${KNOWLEDGE_JAPANESE}`,
        mastery: 0,
        mastery_source: 'computed',
        needs_attention: false,
        review_step: 0,
        next_review_at: null,
        last_answered_at: null,
        updated_at: '2026-01-01T00:00:00Z',
      }
      return { json: { items: [point], total: 1, limit: 25, offset: 0 } }
    }
    if (path === '/api/html_notes/list') {
      const listed = [note, ...others].flatMap((entry) => workbenchResponse(entry, input).json)
      const [html] = workbenchResponse(legacy, input).json
      return { json: [...listed, { ...html, file_name: legacy.fileName, note_type: 'html' }] }
    }
    if (path === `/api/html_notes/task/${legacy.taskId}/html/${legacy.fileName}`) {
      return { contentType: 'text/html; charset=utf-8', body: HTML_NOTE }
    }
    if (path === `/api/vibe-study/notes/${note.taskId}/explanation`) return { json: EXPLANATION }
    if (path === `/api/vibe-study/notes/${note.taskId}/retell`) return { json: { task_id: note.taskId, entries: [] } }
    if (path === '/api/conversations/') {
      return {
        json:
          url.searchParams.get('note_id') === note.taskId ? [{ ...conversation, message_count: messages.length }] : [],
      }
    }
    if (path === '/api/conversations/' + conversation.id) return { json: { ...conversation, messages } }
    if (entry) return workbenchResponse(entry, input)
  })
}

export default async function fonts({ page, context, note, api, open, openReading, readingBaseURL, checkpoint }) {
  assert.ok(openReading, 'fonts scenario needs the reading-mode Vite server')
  const named = (name, content, fileName) => {
    const entry = createNote(name)
    return Object.assign(entry, { content }, fileName && { fileName })
  }
  note.content = CHINESE_NOTE
  const japanese = named('fonts-ja', JAPANESE_NOTE)
  const korean = named('fonts-ko', KOREAN_NOTE)
  const traditional = named('fonts-tw', TRADITIONAL_NOTE)
  japanese.title = '骨の構造'
  korean.title = '한자 漢字'
  traditional.title = '臺灣歷史筆記'
  const japaneseTitle = named('fonts-ja-title', JAPANESE_NOTE)
  const koreanTitle = named('fonts-ko-title', KOREAN_NOTE)
  japaneseTitle.title = '日本語の基礎知識'
  koreanTitle.title = '韓國의 傳統文化'
  const edited = named('fonts-diff', greeting('おはようございます'))
  applyNoteSave(edited, { content: greeting('おはよう'), version: edited.version })
  const others = [japanese, korean, traditional, japaneseTitle, koreanTitle, edited]
  const legacy = named('fonts-html', '', 'note.html')

  const requests = []
  context.on('request', (request) => requests.push(new URL(request.url())))
  await context.addInitScript(() => {
    // The script also runs in sandboxed and blank frames, which have no storage.
    if (location.protocol === 'http:') localStorage.setItem('app_language', 'zh')
  })
  const proposals = []
  fontsApi(api, { note, others, legacy, proposals })
  const paper = paperFixture(api, { seed: ['p1-b1'] })
  paper.translations['p1-b1'] = PAPER_TRANSLATION

  // The first page of the context opens alone, so the downloads counted are those of this one open.
  const downloads = []
  const count = (response) => {
    if (response.url().endsWith('.woff2')) downloads.push(response.body().then((body) => body.length))
  }
  page.on('response', count)

  /** Note body and titles by the style each asks for, in the editor or the reading view. */
  const noteRules = (root) => [
    { face: 'serif', within: `${root} :is(h1, h2)`, texts: ['字形检查笔记', '二级标题'] },
    { face: 'sans', within: `${root} > p`, skip: '.katex, code', texts: ['正文段落', '加粗文字', QUOTED_JAPANESE] },
    { face: 'sans', within: `${root} li`, texts: ['列表第一项', '关海复起'] },
    { face: 'sans', within: `${root} table`, texts: ['表头名称', '直接骨骼'] },
    { face: 'sans', within: `${root} code`, texts: ['变量名称', '代码注释'] },
    { face: 'sans', within: `${root} .mermaid-diagram`, texts: ['起点节点', '终点节点'] },
    { face: 'serif', within: `${root} .katex-html`, texts: ['中文说明'] },
  ]
  /** The study card, then every other piece of the interface. */
  const chinesePage = {
    face: 'sc',
    exclude: [...others.map((entry) => entry.title), JAPANESE_LABEL],
    texts: ['账户'],
  }
  const diagramLabels = '[data-testid="vibe-diagram"] svg text'
  const pageRules = [
    { face: 'sc', within: 'section[aria-label="Vibe 学习"]', exclude: [JAPANESE_LABEL], texts: ['卡片讲解'] },
    { face: 'sans', within: diagramLabels, only: [CHINESE_LABEL], texts: [CHINESE_LABEL] },
    { face: 'ja', within: diagramLabels, only: [JAPANESE_LABEL], texts: [JAPANESE_LABEL] },
    chinesePage,
  ]
  const failures = []
  /** A failed step is recorded and the scenario goes on, so one run gives a verdict on every page. */
  const attempt = async (label, step) => {
    try {
      await step()
    } catch (error) {
      failures.push(`${label}: ${error.message}`)
    }
  }
  const expectFonts = (target, label, rules) =>
    attempt(label, async () => {
      failures.push(...(await wrongFonts(target, rules)).map((problem) => `${label}: ${problem}`))
    })
  const boldIsReal = (target, label) =>
    attempt(label, () => expect.poll(() => syntheticBold(target), { message: 'no synthetic bold' }).toEqual([]))

  await attempt('first open', async () => {
    await open(page)
    await expectFonts(page, 'Chinese note in the editor', [...noteRules('.tiptap'), ...pageRules])
    await boldIsReal(page, 'Chinese note in the editor')
    await page.evaluate(() => document.fonts.ready)
    page.off('response', count)
    const firstOpen = (await Promise.all(downloads)).reduce((sum, size) => sum + size, 0)
    console.log(`Fonts of the first open: ${downloads.length} woff2 files, ${firstOpen} bytes`)
    assert.ok(firstOpen > 0, 'the bundled fonts are downloaded')
    assert.ok(firstOpen < FIRST_OPEN_FONT_BYTES, `first open downloads ${firstOpen} bytes of fonts`)
    await checkpoint('fonts-editor')
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN')
  })

  const visit = (label, address, check) =>
    attempt(label, async () => {
      const target = await context.newPage()
      try {
        await target.goto(address)
        await check(target, label)
      } finally {
        await target.close()
      }
    })
  const contentLang = (target, label, root, lang) =>
    attempt(label, () => expect(target.locator(root)).toHaveAttribute('lang', lang))
  const readingRoot = '.markdown-renderer:not([data-note-overlay] *)'

  const checkReading = () =>
    attempt('Chinese note in the reading view', async () => {
      const target = await context.newPage()
      try {
        await openReading(target)
        const label = 'Chinese note in the reading view'
        await expectFonts(target, label, [...noteRules(readingRoot), ...pageRules])
        await boldIsReal(target, label)
        await checkpoint('fonts-reading', target)
      } finally {
        await target.close()
      }
    })
  /**
   * A note in another language, in the editor and in the reading view: the body takes the faces of its language,
   * while interface labels inside the body and the quiz entry in the outline keep the interface's bundled sans.
   */
  const checkForeignNote = async (entry, { name, lang, texts, extra = () => [], exclude, inspect }) => {
    const surfaces = [
      ['editor', '', '.tiptap'],
      ['reading view', readingBaseURL, readingRoot],
    ]
    for (const [surface, origin, root] of surfaces) {
      const panel = inspect && surface === 'editor' ? '&panel=chat' : ''
      const address = `${origin}/html-notes?note=${entry.taskId}${panel}`
      await visit(`${name} note in the ${surface}`, address, async (target, label) => {
        await openOutline(target.getByRole('button', { name: ZH['Show outline, chapter progress and quizzes'] }))
        await expectFonts(target, label, [
          { face: lang, within: `[data-row="${entry.taskId}"]`, texts: [entry.title] },
          { face: lang, within: root, skip: '[data-note-overlay]', texts, exclude },
          { face: 'sans', within: '[data-rail-list] button[aria-label]', ui: true, texts: [ZH['Not done']] },
          ...extra(root),
        ])
        await contentLang(target, label, root, lang)
        if (inspect && surface === 'editor') await inspect(target)
        await checkpoint(`fonts-${lang}-${surface.replace(' ', '-')}`, target)
      })
    }
  }
  const checkSwitcher = (target, { title }, face, query) =>
    attempt(`quick switcher: ${title}`, async () => {
      await target.getByTestId('note-title-row').getByRole('button', { name: ZH['Search'], exact: true }).click()
      const dialog = target.getByRole('dialog', { name: ZH['Quick switcher'] })
      await dialog.waitFor()
      const within = '#quick-switcher-list [role="option"] .truncate'
      await expectFonts(target, `recent ${title}`, [{ face, within, only: [title], texts: [title] }])
      await dialog.locator('[aria-controls="quick-switcher-list"]').fill(query)
      await expectFonts(target, `highlighted ${title}`, [
        { face, within: within + ' mark', texts: [query] },
        { face, within, skip: 'mark', texts: [title.slice(0, -query.length)] },
      ])
      await target.keyboard.press('Escape')
    })
  const checkTitle = (entry, face, query) =>
    visit(entry.title, '/html-notes?note=' + entry.taskId, async (target) => {
      await target.locator('.tiptap').waitFor()
      await checkSwitcher(target, entry, face, query)
    })
  const inspectJapanese = async (target) => {
    await checkSwitcher(target, japanese, 'ja', '構造')
    await attempt('Mixed quote popup', async () => {
      const editor = target.locator('.tiptap')
      const from = editor.getByText(JAPANESE_PARAGRAPH, { exact: true })
      const to = editor.getByText(CHINESE_PARAGRAPH, { exact: true })
      await from.click()
      await from.evaluate((element) => element.scrollIntoView({ block: 'center' }))
      const box = (locator) =>
        locator.evaluate((element) => {
          const range = document.createRange()
          range.selectNodeContents(element)
          const { left, right, top, height } = range.getBoundingClientRect()
          return { left, right, y: top + height / 2 }
        })
      const start = await box(from)
      const end = await box(to)
      await target.mouse.move(start.left + 1, start.y)
      await target.mouse.down()
      await target.mouse.move(end.right - 1, end.y, { steps: 12 })
      await target.mouse.up()
      const toolbar = target.getByRole('toolbar', { name: '选区工具栏' })
      await expect(toolbar, 'Dragging across two paragraphs opens the toolbar').toBeVisible()
      const popup = target.locator('[data-quoted-context-popup]')
      await expect(popup, 'The selection opens its quote popup').toBeVisible()
      await expectFonts(target, 'Mixed quote in the popup', [
        { face: 'sans', within: '[data-quoted-context-popup]', only: [CHINESE_PARAGRAPH], texts: [CHINESE_PARAGRAPH] },
        { face: 'ja', within: '[data-quoted-context-popup]', only: [JAPANESE_PARAGRAPH], texts: [JAPANESE_PARAGRAPH] },
      ])
      await shot('quote-languages', target)
      await popup.getByText(ZH['Cancel'], { exact: true }).click()
      await popup.waitFor({ state: 'hidden' })
    })
    await attempt('Japanese quote', async () => {
      const paragraph = target.locator('.tiptap').getByText(JAPANESE_PARAGRAPH, { exact: true })
      await paragraph.click()
      await expect(target.getByRole('toolbar', { name: '选区工具栏' }), 'A click clears the previous selection').toBeHidden()
      await paragraph.click({ clickCount: 3 })
      await target.getByRole('toolbar', { name: '选区工具栏' }).getByRole('button', { name: ZH['Add to Chat'] }).click()
      await expectFonts(target, 'Japanese quote in chat', [
        { face: 'ja', textarea: 'textarea[name="quoted-context-badge"]', texts: [JAPANESE_PARAGRAPH] },
      ])
    })
  }
  const checkJapanese = () =>
    checkForeignNote(japanese, {
      name: 'Japanese',
      lang: 'ja',
      inspect: inspectJapanese,
      exclude: [CHINESE_PARAGRAPH, '来自聊天', INSERTED_ANSWER],
      texts: ['日本語のノート', '直と骨と海', '太字'],
      extra: (root) => [
        { face: 'sans', within: root, only: [CHINESE_PARAGRAPH], texts: [CHINESE_PARAGRAPH] },
        { face: 'sans', within: `${root} details[data-chat-insert]`, ui: true, texts: ['来自聊天'] },
        {
          face: 'sans',
          within: `${root} details[data-chat-insert]`,
          only: [INSERTED_ANSWER],
          texts: [INSERTED_ANSWER],
        },
        { ...chinesePage, skip: `${root}, [lang="ja"]` },
      ],
    })
  const checkKorean = () => checkForeignNote(korean, { name: 'Korean', lang: 'ko', texts: ['한글로', '한국어'] })
  const checkTraditional = () =>
    checkForeignNote(traditional, {
      name: 'Traditional Chinese',
      lang: 'zh-TW',
      texts: ['繁體筆記', '我們說來'],
    })
  const checkChat = () =>
    visit('chat', `/html-notes?note=${note.taskId}&panel=chat&conversation=fonts-chat`, async (target, label) => {
      const chat = 'section[aria-label="对话"]'
      await expectFonts(target, label, [
        { face: 'serif', within: `${chat} .font-serif`, only: [CHAT_TITLE], texts: [CHAT_TITLE] },
        { face: 'sans', within: chat, only: [QUESTION, ...CHINESE_LINES], texts: [QUESTION, ...CHINESE_LINES] },
        { face: 'ja', within: chat, only: JAPANESE_LINES, texts: JAPANESE_LINES },
        { face: 'ja', within: `${chat} .prose p`, only: [JAPANESE_PARAGRAPH], texts: [JAPANESE_PARAGRAPH] },
        {
          face: 'sans',
          within: `${chat} .prose p`,
          exclude: [JAPANESE_PARAGRAPH],
          texts: [CHINESE_ANSWER, '加粗结论'],
        },
        { ...chinesePage, exclude: [...chinesePage.exclude, JAPANESE_PARAGRAPH, ...JAPANESE_LINES] },
      ])
      await checkpoint('fonts-chat', target)
      const panel = target.locator(chat)
      const question = panel.locator('[data-question-id="m3"] .whitespace-pre-wrap')
      await expect(question, 'A multi-line question keeps its line breaks').toBeVisible()
      assert.equal(await question.innerText(), MIXED_QUESTIONS[0], 'A mixed question keeps its line breaks')
      await shot('chat-lines', target)
      for (const [index, question] of MIXED_QUESTIONS.entries()) {
        await panel
          .getByRole('button', { name: '编辑', exact: true })
          .nth(index + 1)
          .click()
        await expect(panel.locator('#chat-input')).toHaveValue(question)
        await panel.getByRole('button', { name: '取消', exact: true }).click()
      }
    })
  const paperAddress = '/paper-reader?paper=' + PAPER_TASK
  const checkPaper = () =>
    visit('paper translation', paperAddress, async (target, label) => {
      await expectFonts(target, label, [
        { face: 'sans', within: '.immersive-translate-target-inner', texts: ['论文译文'] },
        chinesePage,
      ])
      await checkpoint('fonts-paper', target)
    })
  /** Runs after `checkPaper`: the fixture holds one paper, whose parse result this replaces. */
  const checkJapanesePaper = () => {
    paper.reparsed = JAPANESE_PAPER
    paper.workspace.notes['p1-b1'] = BLOCK_NOTE
    return visit('Japanese paper', paperAddress, async (target, label) => {
      const root = '.markdown-renderer'
      // The focused label spells out its action, the others keep the short form.
      await target.locator('.mineru-translate-label').first().focus()
      await expectFonts(target, label, [
        {
          face: 'ja',
          within: root,
          skip: '.immersive-translate-target-wrapper, [data-mineru-transient], [data-mineru-note]',
          texts: ['日本語の論文', 'ミトコンドリア'],
        },
        { face: 'sans', within: '.immersive-translate-target-inner', texts: ['论文译文'] },
        { face: 'sans', within: root, ui: true, texts: ['可翻译', '点击翻译'] },
        { face: 'sans', textarea: 'textarea[name="block-note"]', texts: [BLOCK_NOTE] },
      ])
      await checkpoint('fonts-paper-ja', target)
    })
  }
  const checkLegacy = () =>
    visit('legacy HTML note', '/html-notes?note=' + legacy.taskId, async (target, label) => {
      await expectFonts(target, label, [
        { face: 'sans', frame: 'iframe', texts: ['旧版网页笔记', '网页笔记正文'] },
        chinesePage,
      ])
      await checkpoint('fonts-html', target)
    })
  const checkKnowledge = () =>
    visit('knowledge list', '/knowledge', async (target, label) => {
      const rules = [
        { face: 'sans', within: 'table', only: [KNOWLEDGE_CHINESE], texts: [KNOWLEDGE_CHINESE] },
        { face: 'ja', within: 'table', only: [KNOWLEDGE_JAPANESE], texts: [KNOWLEDGE_JAPANESE] },
      ]
      await expectFonts(target, label, rules)
      await shot('knowledge-light', target)
      await target.evaluate(() => localStorage.setItem('theme', 'dark'))
      await target.reload()
      await target.waitForFunction(() => document.documentElement.classList.contains('dark'))
      await expectFonts(target, `${label} (dark)`, rules)
      await shot('knowledge-dark', target)
      await target.evaluate(() => localStorage.setItem('theme', 'light'))
    })

  /** Runs after the other pages: it switches the interface language, which the pages of a context share. */
  const checkDiffs = () =>
    visit('diffs', `/html-notes?note=${edited.taskId}&panel=chat`, async (target) => {
      const inspect = (language, t) =>
        attempt(`diffs in the ${language} interface`, async () => {
          const button = (scope, name) => scope.getByRole('button', { name: t(name), exact: true })
          await button(target.getByTestId('note-title-row'), 'More actions').click()
          await target.getByRole('menuitem', { name: t('Version history') }).click()
          const list = target.getByRole('dialog', { name: t('Version history') })
          await list
            .getByRole('button')
            .filter({ hasText: t('Edit') })
            .click()
          const diff = target.getByRole('dialog', { name: t('Restore this version?') })
          await diff.locator('ins, del').first().waitFor()
          await expectFonts(target, `version diff in the ${language} interface`, [
            { face: 'sans', within: '[role="dialog"] .whitespace-pre-wrap', texts: ['小海每天用', '向小海问好'] },
          ])
          await checkpoint(`fonts-diff-${language}`, target)
          await target.keyboard.press('Escape')
          await diff.waitFor({ state: 'hidden' })
          await target.keyboard.press('Escape')
          await list.waitFor({ state: 'hidden' })

          await button(target.getByRole('region', { name: t('Pending agent proposals') }), 'View').click()
          const proposal = target.getByRole('dialog', { name: t('Agent proposals') })
          const lines = proposal.locator('[data-diff-kind]')
          await lines.first().waitFor()
          await expectFonts(target, `proposal in the ${language} interface`, [
            { face: 'sans', within: '[data-diff-kind]', only: ['+' + CHINESE_PARAGRAPH], texts: [CHINESE_PARAGRAPH] },
            { face: 'ja', within: '[data-diff-kind]', only: ['+' + JAPANESE_PARAGRAPH], texts: [JAPANESE_PARAGRAPH] },
          ])
          await attempt(`proposal lines are monospaced in the ${language} interface`, async () => {
            const families = await lines.evaluateAll((all) => all.map((line) => getComputedStyle(line).fontFamily))
            for (const family of families) assert.match(family, /^ui-monospace/)
          })
          await checkpoint(`fonts-proposal-${language}`, target)
          await target.keyboard.press('Escape')
          await proposal.waitFor({ state: 'hidden' })
        })
      await inspect('Chinese', (key) => ZH[key])
      await target.getByRole('button', { name: 'EN', exact: true }).click()
      await expect(target.locator('html')).toHaveAttribute('lang', 'en')
      await inspect('English', (key) => key)
    })

  // Two pages load at a time: each compiles modules on demand, and more of them outlast the wait on a busy machine.
  const inTurn = async (checks) => {
    for (const check of checks) await check()
  }
  await Promise.all([
    inTurn([checkReading, checkChat, checkKorean, checkTraditional, () => checkTitle(koreanTitle, 'ko', '文化')]),
    inTurn([checkPaper, checkJapanesePaper, checkJapanese, checkLegacy, () => checkTitle(japaneseTitle, 'ja', '知識')]),
  ])
  await checkKnowledge()

  proposals.push(PROPOSAL)
  await checkDiffs()

  await attempt('English interface', async () => {
    await page.bringToFront()
    await page.getByRole('button', { name: 'EN', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  })
  await attempt('Google Fonts', () => {
    const google = requests.filter((url) => /^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname))
    assert.deepEqual(google.map(String), [], 'no request reaches Google Fonts')
  })
  await attempt('extra slices', () => {
    const extra = requests.filter((url) => /-extra-[^/]*\.woff2$/.test(url.pathname))
    assert.deepEqual(extra.map(String), [], 'the multi-megabyte "extra" slices stay on the server')
  })
  assert.equal(failures.length, 0, `${failures.length} font problems:\n${failures.join('\n')}`)
}
