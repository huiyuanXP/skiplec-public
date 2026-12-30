import { contentLabel } from '../lib/contentLabel'
import { GlobalWorkerOptions } from '../lib/pdfjsCompat'
import { getDocument } from './pdfjs'
import { PDF_WORKER_URL } from './pdfWorker'
import {
  offlinePdfBytes,
  readOfflinePdf,
  beginOfflinePdfImport,
  saveOfflinePdf,
  getOfflinePdfSaveMode,
  validateOfflinePdf,
} from './pdfStorage'
import type { OfflineIndexData } from './types'
import { offlineSearchText } from './searchText'
import { appendOfflineHelp } from './help'

export async function extractPdfPageTexts(blob: Blob): Promise<string[]> {
  const task = getDocument({ data: await offlinePdfBytes(blob) })
  try {
    const pdf = await task.promise
    const pages: string[] = []
    for (let page = 1; page <= pdf.numPages; page++) {
      const content = await (await pdf.getPage(page)).getTextContent()
      pages.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '))
    }
    return pages
  } finally {
    await task.destroy()
  }
}

function setLanguage(element: HTMLElement, text: string) {
  const { lang } = contentLabel(text)
  if (lang) element.lang = lang
  else element.removeAttribute('lang')
}

export function renderOfflineIndex(data: OfflineIndexData) {
  GlobalWorkerOptions.workerSrc = PDF_WORKER_URL
  document.title = 'Skiplec · Notes Library'
  const root = document.getElementById('root')
  if (!root) throw new Error('Missing library root')
  root.innerHTML = `<main class="offline-library"><div class="library-controls"><label class="library-search"><span>关键词搜索 / Search</span><input type="search" placeholder="中文 / English，例如 policy iteration" aria-label="搜索笔记与 PDF / Search notes and PDFs"></label><label>搜索范围<select aria-label="搜索范围"><option value="all">课件 + 笔记 / All content</option><option value="notes">仅笔记 / Notes</option><option value="pdf">仅课件 / PDFs</option></select></label><button id="submit-search" type="button">搜索</button><button id="previous-result" type="button" aria-label="上一个结果">↑</button><button id="next-result" type="button" aria-label="下一个结果">↓</button><button id="clear-search" type="button">清除</button><button id="toggle-results" type="button" aria-expanded="true" aria-controls="library-results">收起结果</button></div><section class="library-instructions" aria-label="使用说明"></section><p class="library-status" role="status" aria-live="polite"></p><section id="library-results" class="library-grid" aria-label="笔记列表"></section><p class="library-empty" hidden>暂无匹配内容 / No matching notes</p></main>`
  const style = document.createElement('style')
  style.textContent = `body{margin:0;background:#f5f3ee;color:#242722;font-family:var(--font-sans)}.offline-library{max-width:1100px;margin:auto;padding:24px 32px 48px}.library-controls{display:flex;flex-wrap:wrap;align-items:end;gap:8px;margin-bottom:16px}.library-controls label{font-size:11px;color:#67705f;display:flex;flex-direction:column;gap:7px}.library-search{flex:1;min-width:220px}.library-controls input,.library-controls select,.library-controls button{font:inherit;background:#fff;border:1px solid #98a38c;border-radius:9px;padding:12px;color:#263423;font-size:13px;box-shadow:0 1px 2px #273a2914}.library-controls input:hover,.library-controls select:hover{border-color:#6f7d63}.library-controls input:focus-visible,.library-controls select:focus-visible,.library-controls button:focus-visible{outline:2px solid #344c35;outline-offset:1px}.library-controls button{cursor:pointer;background:#fff;color:#344c35;font-weight:500}.library-controls button:hover{background:#eef2ea;border-color:#6f7d63}.library-controls #submit-search{background:#344c35;border-color:#344c35;color:#fff}.library-controls #submit-search:hover{background:#2a3e2b}.library-status{font-size:13px;min-height:20px;color:#344c35}.library-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:20px}.library-card{cursor:pointer;transition:transform .15s ease,box-shadow .15s ease;background:#fff;border:1px solid #bcc5b1;box-shadow:0 1px 2px #273a2914;border-radius:14px;padding:23px;min-width:0}.library-card h2{font-size:19px;font-weight:550;letter-spacing:-.4px;margin:6px 0 12px}.library-card .library-number{font:11px monospace;color:#7d8874}.library-note-link{display:block;color:#344c35;text-decoration:none;font-size:12px;font-weight:600;margin:12px 0}.library-drop{border:2px dashed #98a38c;background:#f8faf6;border-radius:9px;padding:19px 12px;text-align:center;cursor:pointer;line-height:1.6;font-size:12px;color:#5a6950;display:block}.library-drop:hover{border-color:#6f7d63}.library-drop.drag-over{border-color:#344c35;background:#e5eddf}.library-drop strong{display:block;color:#344c35;margin-bottom:5px;font-weight:500;overflow-wrap:anywhere}.library-drop input{display:none}.library-snippet{font-size:12px;color:#7a8274;line-height:1.7;white-space:pre-wrap;max-height:66px;overflow:hidden}.library-pdf-status{font-size:11px;color:#697c5d;min-height:16px;margin:10px 0 0}.library-card.pdf-imported{border:2px solid #27814b;background:#f5fcf6}.pdf-imported .library-pdf-status{color:#18763e;font-size:13px;font-weight:650}.library-card.pdf-session{border-color:#c89a48;background:#fff9ec}.pdf-session .library-pdf-status{color:#886326;font-weight:600}.library-pdf-preview{display:block;max-width:100%;max-height:200px;width:auto;margin:14px auto 0;border:1px solid #d9ded2;border-radius:5px}.library-pdf-preview[hidden]{display:none}.library-grid[hidden]{display:none}.library-card:hover{transform:translateY(-2px);box-shadow:0 6px 20px #273a2915}.library-card:focus-visible,.library-card.search-active{outline:2px solid #cd7d1b;outline-offset:3px}.library-snippet mark{background:#ffe66b;color:#242722}.search-active .library-snippet mark{background:#ff9b36}.library-instructions{font-size:12px;line-height:1.75;color:#52634c;border:1px solid #bcc5b1;background:#fff;border-radius:10px;padding:14px 18px;margin-bottom:20px}.library-instructions h3{font-size:14px;font-weight:600;margin:0 0 6px}.library-instructions p{margin:5px 0}.library-instructions a{color:#344c35;text-decoration:underline}.library-empty{text-align:center;padding:40px;color:#67705f}@media(max-width:650px){.offline-library{padding:28px 18px}.library-controls{flex-wrap:wrap}.library-search{flex-basis:100%}}`
  document.head.appendChild(style)
  const queryElement = <T extends Element>(selector: string): T => {
    const element = root.querySelector<T>(selector)
    if (!element) throw new Error(`Missing library element: ${selector}`)
    return element
  }
  const search = queryElement<HTMLInputElement>('input[type="search"]')
  const scope = queryElement<HTMLSelectElement>('select')
  const grid = queryElement<HTMLElement>('.library-grid')
  appendOfflineHelp(queryElement<HTMLElement>('.library-instructions'))
  let activeResult = -1
  let visibleCards: HTMLElement[] = []
  const cards = new Map<
    string,
    {
      element: HTMLElement
      link: HTMLAnchorElement
      snippet: HTMLElement
      status: HTMLElement
      preview: HTMLCanvasElement
    }
  >()
  const busy = new Set<string>()
  const noteTexts = new Map(data.notes.map((note) => [note.htmlFile, offlineSearchText(note.content)]))

  function applySearch() {
    const query = search.value.trim().toLocaleLowerCase()
    let visible = 0
    visibleCards = []
    activeResult = -1
    for (const note of data.notes) {
      const card = cards.get(note.htmlFile)
      if (!card) continue
      const content = noteTexts.get(note.htmlFile) ?? ''
      const noteText = `${note.title}\n${content}`
      const pdfText = `${note.pdfText || ''}\n${note.pdfPageTexts?.join('\n') || ''}`
      const noteMatch = scope.value !== 'pdf' && noteText.toLocaleLowerCase().includes(query)
      const pdfMatch = scope.value !== 'notes' && pdfText.toLocaleLowerCase().includes(query)
      const matches = !query || noteMatch || pdfMatch
      card.element.hidden = !matches
      card.element.classList.remove('search-active')
      if (matches) {
        visible++
        visibleCards.push(card.element)
      }
      const page =
        query && pdfMatch && (!noteMatch || scope.value === 'pdf')
          ? note.pdfPageTexts?.findIndex((text) => text.toLocaleLowerCase().includes(query))
          : -1
      const parameters = new URLSearchParams()
      if (query) parameters.set('q', search.value.trim())
      if (page !== undefined && page >= 0) parameters.set('page', String(page + 1))
      card.link.href = `${encodeURIComponent(note.htmlFile)}${parameters.size ? `?${parameters}` : ''}`
      const fromPdf = pdfMatch && !noteMatch
      const text = fromPdf ? pdfText : content
      const match = query ? text.toLocaleLowerCase().indexOf(query) : 0
      const snippet = text.slice(Math.max(0, match - 60), Math.max(0, match - 60) + 190)
      setLanguage(card.snippet, snippet)
      card.snippet.replaceChildren()
      let offset = 0
      let found = query ? snippet.toLocaleLowerCase().indexOf(query) : -1
      while (found >= 0) {
        card.snippet.append(snippet.slice(offset, found))
        const mark = document.createElement('mark')
        mark.textContent = snippet.slice(found, found + query.length)
        card.snippet.append(mark)
        offset = found + query.length
        found = snippet.toLocaleLowerCase().indexOf(query, offset)
      }
      card.snippet.append(snippet.slice(offset))
    }
    queryElement<HTMLElement>('.library-empty').hidden = visible > 0
  }

  async function rememberPdf(
    note: OfflineIndexData['notes'][number],
    blob: Blob,
    target?: ReturnType<typeof beginOfflinePdfImport>,
  ) {
    await validateOfflinePdf(blob, note.pdfPages)
    const texts = await extractPdfPageTexts(blob)
    const card = cards.get(note.htmlFile)
    if (!card) return
    const task = getDocument({ data: await offlinePdfBytes(blob) })
    const preview = document.createElement('canvas')
    let rendered = false
    try {
      const pdf = await task.promise
      const page = await pdf.getPage(1)
      const viewport = page.getViewport({ scale: 260 / page.getViewport({ scale: 1 }).width })
      const context = preview.getContext('2d')
      if (context) {
        preview.width = viewport.width
        preview.height = viewport.height
        await page.render({ canvasContext: context, viewport }).promise
        rendered = true
      }
    } finally {
      await task.destroy()
    }
    let mode: 'disk' | 'session' | undefined
    try {
      mode = target
        ? await saveOfflinePdf(data.bundleId, note.pdfFile, blob, target)
        : await getOfflinePdfSaveMode(data.bundleId, note.pdfFile)
    } catch {
      mode = undefined
    }
    note.pdfPageTexts = texts
    note.pdfText = texts.join('\n')
    if (rendered) {
      card.preview.width = preview.width
      card.preview.height = preview.height
      card.preview.getContext('2d')?.drawImage(preview, 0, 0)
      card.preview.hidden = false
    }
    card.element.classList.toggle('pdf-imported', mode === 'disk')
    card.element.classList.toggle('pdf-session', mode === 'session')
    card.status.textContent =
      mode === 'disk'
        ? `✓ PDF 已保存并替换 · ${texts.length} 页 / PDF saved and replaced`
        : mode === 'session'
          ? `✓ 临时使用 · ${texts.length} 页 · 本次会话有效 / This session only`
          : `待保存 · ${texts.length} 页 · 浏览器存储受限，请保持当前页面 / Temporary preview; keep this page open`
    applySearch()
  }

  async function replacePdf(note: OfflineIndexData['notes'][number], file: File) {
    if (busy.has(note.htmlFile)) return
    const card = cards.get(note.htmlFile)
    if (!card) return
    const target = beginOfflinePdfImport(data.bundleId)
    busy.add(note.htmlFile)
    card.element.setAttribute('aria-busy', 'true')
    card.status.textContent = '正在读取 PDF / Reading PDF…'
    try {
      await rememberPdf(note, file, target)
    } catch (error) {
      card.status.textContent = error instanceof Error ? error.message : 'PDF 导入失败 / PDF import failed'
    } finally {
      busy.delete(note.htmlFile)
      card.element.removeAttribute('aria-busy')
    }
  }

  for (const [position, note] of data.notes.entries()) {
    const card = document.createElement('article')
    card.className = 'library-card'
    card.tabIndex = 0
    card.setAttribute('role', 'link')
    card.setAttribute('aria-label', `打开笔记：${note.title}`)
    const number = document.createElement('p')
    number.className = 'library-number'
    number.textContent = `${String(position + 1).padStart(2, '0')} / NOTE`
    const title = document.createElement('h2')
    title.textContent = note.title
    setLanguage(title, note.title)
    const link = document.createElement('a')
    link.className = 'library-note-link'
    link.textContent = '打开笔记 ↗ / Open notes'
    card.addEventListener('click', (event) => {
      if ((event.target as Element).closest('.library-drop, a, button, input, select, textarea')) return
      link.click()
    })
    card.addEventListener('keydown', (event) => {
      if (event.target === card && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault()
        link.click()
      }
    })
    const snippet = document.createElement('p')
    snippet.className = 'library-snippet'
    const drop = document.createElement('label')
    drop.className = 'library-drop'
    drop.tabIndex = 0
    drop.setAttribute('role', 'button')
    drop.setAttribute('aria-label', `${note.title} PDF`)
    const filename = document.createElement('strong')
    filename.textContent = note.pdfFile
    setLanguage(filename, note.pdfFile)
    const hint = document.createElement('span')
    hint.textContent = '拖入 PDF 或点击选择 / Drop or choose PDF'
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.pdf,application/pdf'
    input.setAttribute('aria-label', `${note.title} PDF`)
    drop.append(filename, hint, input)
    drop.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        input.click()
      }
    })
    input.addEventListener('change', () => {
      const file = input.files?.[0]
      if (file) void replacePdf(note, file)
      input.value = ''
    })
    drop.addEventListener('dragover', (event) => {
      event.preventDefault()
      drop.classList.add('drag-over')
    })
    drop.addEventListener('dragleave', () => drop.classList.remove('drag-over'))
    drop.addEventListener('drop', (event) => {
      event.preventDefault()
      drop.classList.remove('drag-over')
      const file = event.dataTransfer?.files[0]
      if (file) void replacePdf(note, file)
    })
    const pdfStatus = document.createElement('p')
    pdfStatus.className = 'library-pdf-status'
    pdfStatus.setAttribute('role', 'status')
    pdfStatus.textContent = data.copyright ? '等待对应 PDF / Awaiting PDF' : '课件与笔记已分离 / Separate PDF file'
    const preview = document.createElement('canvas')
    preview.className = 'library-pdf-preview'
    preview.setAttribute('aria-label', 'PDF 第 1 页预览')
    preview.hidden = true
    card.append(number, title, link, snippet, drop, preview, pdfStatus)
    grid.appendChild(card)
    cards.set(note.htmlFile, { element: card, link, snippet, status: pdfStatus, preview })
    void readOfflinePdf(data.bundleId, note.pdfFile)
      .then((blob) => {
        if (blob && !busy.has(note.htmlFile)) {
          busy.add(note.htmlFile)
          return rememberPdf(note, blob).finally(() => busy.delete(note.htmlFile))
        }
      })
      .catch(() => undefined)
  }
  const moveResult = (direction: number) => {
    if (!visibleCards.length || !search.value.trim()) return
    grid.hidden = false
    queryElement<HTMLButtonElement>('#toggle-results').textContent = '收起结果'
    queryElement<HTMLButtonElement>('#toggle-results').setAttribute('aria-expanded', 'true')
    activeResult =
      activeResult < 0
        ? direction > 0
          ? 0
          : visibleCards.length - 1
        : (activeResult + direction + visibleCards.length) % visibleCards.length
    visibleCards.forEach((card, index) => card.classList.toggle('search-active', index === activeResult))
    visibleCards[activeResult]?.scrollIntoView?.({ block: 'nearest' })
  }
  queryElement('#previous-result').addEventListener('click', () => moveResult(-1))
  queryElement('#next-result').addEventListener('click', () => moveResult(1))
  queryElement('#submit-search').addEventListener('click', () => {
    applySearch()
    moveResult(1)
  })
  queryElement('#clear-search').addEventListener('click', () => {
    search.value = ''
    grid.hidden = false
    queryElement('#toggle-results').textContent = '收起结果'
    queryElement('#toggle-results').setAttribute('aria-expanded', 'true')
    applySearch()
    search.focus()
  })
  queryElement('#toggle-results').addEventListener('click', () => {
    grid.hidden = !grid.hidden
    queryElement('#toggle-results').textContent = grid.hidden ? '展开结果' : '收起结果'
    queryElement('#toggle-results').setAttribute('aria-expanded', String(!grid.hidden))
  })
  const onShortcut = (event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      search.focus()
    }
  }
  document.addEventListener('keydown', onShortcut)
  window.addEventListener('pagehide', () => document.removeEventListener('keydown', onShortcut), { once: true })
  search.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveResult(event.key === 'ArrowDown' ? 1 : -1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      applySearch()
      moveResult(1)
    }
  })
  search.addEventListener('input', applySearch)
  scope.addEventListener('change', applySearch)
  applySearch()
}
