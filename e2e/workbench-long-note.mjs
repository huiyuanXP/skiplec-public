import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

const sentence = '课前先整理定义和例题，课后再复述每一步推导，比较不同方法的适用条件。'
const paragraphs = Array.from({ length: 1000 }, (_, index) => `第${index + 1}段：` + sentence.repeat(4))
const ending = '课程总结。'
const addition = '复习完成。'
const edited = ending + addition

const since = (start) => Math.round(performance.now() - start)

/** A note of about 140,000 characters opens, scrolls, saves an edit at its end and reloads with its full text. */
export default async function longNote({ page, context, open, reload, note, checkpoint }) {
  note.content = ['# ' + note.title, ...paragraphs, ending].join('\n\n')
  const browser = context.browser()
  const metrics = {
    browser: browser.browserType().name(),
    version: browser.version(),
    characters: note.content.length,
  }
  // WebKit takes about 9 s to reload a note this long on a busy machine, close to the shared 12 s limit.
  page.setDefaultTimeout(30_000)
  const editor = page.locator('.tiptap')
  const paragraph = (text) => editor.getByText(text, { exact: true })

  const opening = performance.now()
  await open(page)
  await paragraph(ending).waitFor()
  metrics.openMs = since(opening)

  const first = editor.locator('p').first()
  await first.hover()
  const { y: top } = await first.boundingBox()
  const scrolling = performance.now()
  await page.mouse.wheel(0, 900)
  await page.waitForFunction((y) => document.querySelector('.tiptap p').getBoundingClientRect().top < y - 500, top)
  metrics.scrollMs = since(scrolling)

  await paragraph(ending).click()
  await page.keyboard.press('End')
  const save = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/note'))
  const editing = performance.now()
  await page.keyboard.insertText(addition)
  await paragraph(edited).waitFor()
  metrics.editMs = since(editing)
  assert.equal((await save).status(), 200)
  await page.locator('button[aria-description^="Saved ·"]').waitFor()
  metrics.editToSavedMs = since(editing)
  assert.ok(note.content.trimEnd().endsWith(edited), 'The saved note must end with the added text')
  assert.ok(note.content.includes(paragraphs[0]), 'The saved note must keep paragraph 1')
  assert.ok(note.content.includes(paragraphs[999]), 'The saved note must keep paragraph 1000')
  await checkpoint('long-note-saved')

  const reloading = performance.now()
  await reload(page)
  await paragraph(edited).waitFor()
  metrics.reloadMs = since(reloading)
  assert.deepEqual(await editor.locator('p').allTextContents(), [...paragraphs, edited])

  console.log('Long note metrics ' + JSON.stringify(metrics))
}
