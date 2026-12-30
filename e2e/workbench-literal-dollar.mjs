import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { expect } from './workbench-wait.mjs'

const DISPLAY_MATH = ['$$', 'a = b \\\\', 'c = d', '$$'].join('\n')
const PREFIX = [
  '## 变量 \\$HOME',
  '运行 \\$HOME 下的脚本，再看 \\$PATH。',
  '奖金 $20,000 的竞赛。',
  '能量 $E = mc^2$ 与 \\$5。',
  '- 单价 \\$3\n- 折后 \\$2',
  '> 预算 \\$8 与 $x$',
  '| 项目 | 数值 |\n| --- | --- |\n| 单价 | \\$7 |\n| 公式 | $y$ |',
  '`echo $HOME $PATH`',
  '[文档](https://example.com/$a/$b)',
  DISPLAY_MATH,
].join('\n\n')
const ENDING = '结尾'
const TYPED = '，票价 $5 到 $10'
const SAVED_TYPED = '结尾，票价 \\$5 到 \\$10'
const SAVED_RELOADED = SAVED_TYPED + '。'

const contentWith = (ending) => PREFIX + '\n\n' + ending

export default async function literalDollar({ page, note, open, reload, checkpoint }) {
  const editor = page.locator('.tiptap')
  const formulas = editor.locator('.tiptap-math')
  const displays = editor.locator('.tiptap-math-display')
  const lastParagraph = editor.locator('p').last()
  const screenshots = process.env.LITERAL_DOLLAR_SCREENSHOT_DIR
  const records = process.argv.includes('--record') || process.env.GITHUB_ACTIONS === 'true'
  const shot = async (name) => {
    if (records) {
      await checkpoint(name)
    } else if (screenshots) {
      await mkdir(screenshots, { recursive: true })
      await page.screenshot({ path: path.join(screenshots, name + '.png') })
    }
  }
  const nextSave = () =>
    page.waitForResponse((response) => response.request().method() === 'PUT' && response.url().endsWith('/note'))
  const savedButton = page.locator('button[aria-description^="Saved ·"]')
  const savedContent = () => note.writes.at(-1).content

  note.content = contentWith(ENDING)
  await open(page)
  await expect(editor.locator('h2'), 'The heading shows a literal dollar without its backslash').toHaveText(
    '变量 $HOME',
  )
  await expect(
    editor.locator('p').filter({ hasText: '运行' }),
    'The opening paragraph shows literal dollars without backslashes',
  ).toContainText('运行 $HOME 下的脚本，再看 $PATH。')
  await expect(formulas, 'Opening renders every formula once').toHaveCount(4)
  await expect(displays, 'Opening renders the multi-line formula as one display formula').toHaveCount(1)
  await shot('literal-dollar-1-open')

  const firstSave = nextSave()
  await lastParagraph.click()
  await page.keyboard.press('End')
  await page.keyboard.type(TYPED)
  await expect(lastParagraph, 'The typed dollar amounts stay plain text').toHaveText(ENDING + TYPED)
  await expect(lastParagraph.locator('.tiptap-math'), 'The typed amounts create no formula').toHaveCount(0)
  assert.equal((await firstSave).status(), 200)
  await savedButton.waitFor()
  assert.equal(savedContent(), contentWith(SAVED_TYPED), 'Only the last paragraph escapes the two amounts on save')
  await shot('literal-dollar-2-typed')

  await reload(page)
  await expect(editor.locator('h2'), 'After reload the heading still shows a plain dollar').toHaveText('变量 $HOME')
  await expect(
    editor.locator('p').filter({ hasText: '运行' }),
    'After reload the opening paragraph keeps its plain dollars',
  ).toHaveText('运行 $HOME 下的脚本，再看 $PATH。')
  await expect(lastParagraph, 'After reload the typed text stays plain').toHaveText(ENDING + TYPED)
  await expect(formulas, 'After reload all formulas remain').toHaveCount(4)
  await expect(displays, 'After reload the display formula remains').toHaveCount(1)

  const secondSave = nextSave()
  await lastParagraph.click()
  await page.keyboard.press('End')
  await page.keyboard.type('。')
  await expect(lastParagraph, 'The extra character appends to the last paragraph').toHaveText(ENDING + TYPED + '。')
  assert.equal((await secondSave).status(), 200)
  await savedButton.waitFor()
  assert.equal(savedContent(), contentWith(SAVED_RELOADED), 'The second save keeps every earlier block verbatim')
  await shot('literal-dollar-4-reloaded')

  const formulaSave = nextSave()
  await lastParagraph.click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('$x^2$')
  await expect(formulas, 'Typing a formula appends a fifth formula node').toHaveCount(5)
  await expect(lastParagraph.locator('.tiptap-math'), 'The new paragraph is the typed formula').toHaveCount(1)
  assert.equal((await formulaSave).status(), 200)
  await savedButton.waitFor()
  assert.equal(
    savedContent(),
    contentWith(SAVED_RELOADED) + '\n\n$x^2$',
    'The new formula saves with dollar delimiters',
  )

  const editSave = nextSave()
  await page.keyboard.press('Backspace')
  await expect(lastParagraph, 'Backspace expands the formula to its source').toHaveText('$x^2$')
  await expect(lastParagraph.locator('.tiptap-math'), 'The expanded source is text, not a formula node').toHaveCount(0)
  // On macOS the Home key scrolls the page; Command+Left moves the caret to the line start.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowLeft' : 'Home')
  for (let step = 0; step < 3; step += 1) await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Delete')
  await page.keyboard.type('3')
  await expect(lastParagraph, 'The edited source stays plain text until saved').toHaveText('$x^3$')
  assert.equal((await editSave).status(), 200)
  await savedButton.waitFor()
  assert.equal(savedContent(), contentWith(SAVED_RELOADED) + '\n\n$x^3$', 'The edited formula saves unescaped')
  assert.ok(!savedContent().includes('\\$x^3'), 'The saved formula carries no backslashes')

  await reload(page)
  await expect(formulas, 'After reload the edited formula parses as a formula node').toHaveCount(5)
  await expect(displays, 'After reload the display formula is still display').toHaveCount(1)
  await expect(lastParagraph.locator('.tiptap-math'), 'The edited formula reloads as a formula').toHaveCount(1)
  await expect(lastParagraph.locator('.katex annotation'), 'The reloaded formula keeps the edited source').toHaveText(
    'x^3',
  )
  await shot('literal-dollar-6-formula')

  const approxSave = nextSave()
  await lastParagraph.click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('误差 $\\approx$5 个')
  await expect(lastParagraph.locator('.tiptap-math'), 'The typed approximation becomes a formula').toHaveCount(1)
  await expect(lastParagraph.locator('.katex annotation'), 'The approximation keeps its LaTeX source').toHaveText(
    '\\approx',
  )
  await expect(formulas, 'The approximation adds a sixth formula node').toHaveCount(6)
  assert.equal((await approxSave).status(), 200)
  await savedButton.waitFor()
  const approxParagraph = '误差 $\\approx$5 个'
  assert.ok(savedContent().endsWith('\n\n' + approxParagraph), 'The approximation saves with its dollar delimiters')
  assert.ok(!savedContent().includes('\\$\\approx'), 'The approximation opening dollar is not escaped')
  assert.ok(!savedContent().includes('\\\\approx'), 'The approximation command keeps a single backslash')

  await reload(page)
  await expect(lastParagraph.locator('.tiptap-math'), 'After reload the approximation is still a formula').toHaveCount(
    1,
  )
  await expect(
    lastParagraph.locator('.katex annotation'),
    'After reload the approximation keeps its source',
  ).toHaveText('\\approx')
  await expect(formulas, 'After reload the approximation stays among six formulas').toHaveCount(6)

  const extraApproxSave = nextSave()
  await lastParagraph.click()
  await page.keyboard.press('End')
  await page.keyboard.type('。')
  await expect(lastParagraph, 'The extra character follows the approximation formula').toContainText('5 个。')
  assert.equal((await extraApproxSave).status(), 200)
  await savedButton.waitFor()
  assert.ok(
    savedContent().endsWith('\n\n' + approxParagraph + '。'),
    'The next save keeps the approximation with its dollar delimiters',
  )
  assert.ok(!savedContent().includes('\\$\\approx'), 'The next save keeps the opening dollar unescaped')
  assert.ok(!savedContent().includes('\\\\approx'), 'The next save keeps the command backslash single')
  await shot('literal-dollar-7-number')
}
