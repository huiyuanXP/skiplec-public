import { Editor } from '@tiptap/core'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { htmlToMarkdown, markdownToEditorHtml } from '@/utils/markdownConverter'
import { getDefaultExtensions } from './index'
import { deleteSelectionInput } from './SelectionInput'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

type Loc = [text: string, offset?: number, occurrence?: number]
type AtomLoc = { type: string; index?: number; latex?: string }
type Op = 'Enter' | 'type' | 'Backspace' | 'paste'

interface Case {
  name: string
  html: string
  from?: Loc
  to?: Loc
  atom?: AtomLoc
  reverse?: boolean
}

const H = '<h2>Heading</h2>'
const END = '<p>End</p>'
const LIST = '<ul><li><p>item one</p></li><li><p>item two</p></li></ul>'
const NESTED =
  '<ul><li><p>outer</p><ul><li><p>inner a</p></li><li><p>inner b</p></li></ul></li><li><p>last</p></li></ul>'
const TABLE =
  '<table><thead><tr><th><p>AA</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table>'
const COMPLEX =
  '<table><thead><tr><th><p>H1</p></th><th><p>H2</p></th></tr></thead><tbody><tr><td><p>p1</p><p>p2</p></td><td><ul><li><p>li1</p></li><li><p>li2</p></li></ul></td></tr><tr><td><p>c3</p></td><td><p>d3</p></td></tr></tbody></table>'
const MATH = (attrs: string) => `<span ${attrs} data-evaluate="no" data-type="inlineMath"></span>`
const X_MATH = MATH('data-latex="x^2" data-display="no"')
const Y_MATH = MATH('data-latex="y" data-display="yes"')
const A_MATH = MATH('data-latex="a" data-display="no"')
const B_MATH = MATH('data-latex="b" data-display="no"')
const IMAGE = '<img class="note-image" src="data:image/png;base64,iVBORw0KGgo=" alt="">'
const DIAGRAM = markdownToEditorHtml('```mermaid\ngraph LR\nA --> B\n```')
const CELLS: Case = { name: 'across cells', html: TABLE + END, from: ['AA', 1], to: ['dd', 1] }

const cases: Case[] = [
  { name: 'heading start -> list first', html: H + LIST + END, from: ['Heading', 0], to: ['item one', 4] },
  { name: 'heading middle -> list first', html: H + LIST + END, from: ['Heading', 3], to: ['item one', 4] },
  { name: 'heading middle -> list second', html: H + LIST + END, from: ['Heading', 3], to: ['item two', 4] },
  { name: 'heading middle -> nested list', html: H + NESTED + END, from: ['Heading', 3], to: ['inner b', 3] },
  { name: 'list -> heading', html: LIST + H, from: ['item two', 4], to: ['Heading', 3] },
  { name: 'list -> heading reverse', html: LIST + H, from: ['item two', 4], to: ['Heading', 3], reverse: true },
  { name: 'table -> heading', html: TABLE + H, from: ['dd', 1], to: ['Heading', 3] },
  { name: 'table -> heading reverse', html: TABLE + H, from: ['dd', 1], to: ['Heading', 3], reverse: true },
  { name: 'heading start -> table first', html: H + TABLE + END, from: ['Heading', 0], to: ['AA', 1] },
  { name: 'heading middle -> table first', html: H + TABLE + END, from: ['Heading', 3], to: ['AA', 1] },
  {
    name: 'heading middle -> table same row second',
    html: H + TABLE + END,
    from: ['Heading', 3],
    to: ['BB', 1],
  },
  {
    name: 'heading middle -> table next row first',
    html: H + TABLE + END,
    from: ['Heading', 3],
    to: ['cc', 1],
  },
  { name: 'heading middle -> table last cell', html: H + TABLE + END, from: ['Heading', 3], to: ['dd', 1] },
  { name: 'heading start -> table last cell', html: H + TABLE + END, from: ['Heading', 0], to: ['dd', 1] },
  { name: 'cell -> cell', html: TABLE + END, from: ['AA', 1], to: ['dd', 1] },
  {
    name: 'heading start -> complex table list cell',
    html: H + COMPLEX + END,
    from: ['Heading', 0],
    to: ['li1', 1],
  },
  {
    name: 'heading middle -> complex table multi paragraph',
    html: H + COMPLEX + END,
    from: ['Heading', 3],
    to: ['p2', 1],
  },
  { name: 'span whole table', html: '<p>Before</p>' + TABLE + '<p>After</p>', from: ['Before', 3], to: ['After', 2] },
  { name: 'span whole list', html: '<p>Before</p>' + LIST + '<p>After</p>', from: ['Before', 3], to: ['After', 2] },
  { name: 'divider before|hr|tail', html: '<p>Before</p><hr><p>Tail</p>', from: ['Before', 6], to: ['Tail', 0] },
  { name: 'divider bef|ore hr tail', html: '<p>Before</p><hr><p>Tail</p>', from: ['Before', 3], to: ['Tail', 0] },
  { name: 'divider before hr ta|il', html: '<p>Before</p><hr><p>Tail</p>', from: ['Before', 6], to: ['Tail', 2] },
  {
    name: 'atom inline formula mid',
    html: `<p>before ${X_MATH} after</p>`,
    atom: { type: 'inlineMath', latex: 'x^2' },
  },
  {
    name: 'atom display formula',
    html: `<p>before</p><p>${Y_MATH}</p><p>after</p>`,
    atom: { type: 'inlineMath', latex: 'y' },
  },
  { name: 'atom formula paragraph start', html: `<p>${A_MATH} after</p>`, atom: { type: 'inlineMath', latex: 'a' } },
  { name: 'atom formula paragraph end', html: `<p>before ${B_MATH}</p>`, atom: { type: 'inlineMath', latex: 'b' } },
  { name: 'atom adjacent first formula', html: `<p>${A_MATH}${B_MATH}</p>`, atom: { type: 'inlineMath', latex: 'a' } },
  { name: 'atom adjacent second formula', html: `<p>${A_MATH}${B_MATH}</p>`, atom: { type: 'inlineMath', latex: 'b' } },
  { name: 'atom divider', html: '<p>before</p><hr><p>after</p>', atom: { type: 'horizontalRule' } },
  { name: 'atom image', html: `<p>before</p>${IMAGE}<p>after</p>`, atom: { type: 'image' } },
]

const EXPECTED: Record<string, Record<Op, string>> = {
  'heading start -> list first': {
    Enter: '<p></p><h2> one</h2><ul><li><p>item two</p></li></ul><p>End</p>',
    type: '<h2>X one</h2><ul><li><p>item two</p></li></ul><p>End</p>',
    Backspace: '<h2> one</h2><ul><li><p>item two</p></li></ul><p>End</p>',
    paste: '<h2>X one</h2><ul><li><p>item two</p></li></ul><p>End</p>',
  },
  'heading middle -> list first': {
    Enter: '<h2>Hea</h2><h2> one</h2><ul><li><p>item two</p></li></ul><p>End</p>',
    type: '<h2>HeaX one</h2><ul><li><p>item two</p></li></ul><p>End</p>',
    Backspace: '<h2>Hea one</h2><ul><li><p>item two</p></li></ul><p>End</p>',
    paste: '<h2>HeaX one</h2><ul><li><p>item two</p></li></ul><p>End</p>',
  },
  'heading middle -> list second': {
    Enter: '<h2>Hea</h2><h2> two</h2><p>End</p>',
    type: '<h2>HeaX two</h2><p>End</p>',
    Backspace: '<h2>Hea two</h2><p>End</p>',
    paste: '<h2>HeaX two</h2><p>End</p>',
  },
  'heading middle -> nested list': {
    Enter: '<h2>Hea</h2><h2>er b</h2><ul><li><p>last</p></li></ul><p>End</p>',
    type: '<h2>HeaXer b</h2><ul><li><p>last</p></li></ul><p>End</p>',
    Backspace: '<h2>Heaer b</h2><ul><li><p>last</p></li></ul><p>End</p>',
    paste: '<h2>HeaXer b</h2><ul><li><p>last</p></li></ul><p>End</p>',
  },
  'list -> heading': {
    Enter: '<ul><li><p>item one</p></li><li><p>item</p></li><li><p>ding</p></li></ul><p></p>',
    type: '<ul><li><p>item one</p></li><li><p>itemXding</p></li></ul><p></p>',
    Backspace: '<ul><li><p>item one</p></li><li><p>itemding</p></li></ul><p></p>',
    paste: '<ul><li><p>item one</p></li><li><p>itemXding</p></li></ul><p></p>',
  },
  'list -> heading reverse': {
    Enter: '<ul><li><p>item one</p></li><li><p>item</p></li><li><p>ding</p></li></ul><p></p>',
    type: '<ul><li><p>item one</p></li><li><p>itemXding</p></li></ul><p></p>',
    Backspace: '<ul><li><p>item one</p></li><li><p>itemding</p></li></ul><p></p>',
    paste: '<ul><li><p>item one</p></li><li><p>itemXding</p></li></ul><p></p>',
  },
  'table -> heading': {
    Enter:
      '<table><thead><tr><th><p>AA</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>d</p><p></p></td></tr></tbody></table><h2>ding</h2><p></p>',
    type: '<table><thead><tr><th><p>AA</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dX</p></td></tr></tbody></table><h2>ding</h2><p></p>',
    Backspace:
      '<table><thead><tr><th><p>AA</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>d</p></td></tr></tbody></table><h2>ding</h2><p></p>',
    paste:
      '<table><thead><tr><th><p>AA</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dX</p></td></tr></tbody></table><h2>ding</h2><p></p>',
  },
  'table -> heading reverse': {
    Enter:
      '<table><thead><tr><th><p>AA</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>d</p><p></p></td></tr></tbody></table><h2>ding</h2><p></p>',
    type: '<table><thead><tr><th><p>AA</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dX</p></td></tr></tbody></table><h2>ding</h2><p></p>',
    Backspace:
      '<table><thead><tr><th><p>AA</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>d</p></td></tr></tbody></table><h2>ding</h2><p></p>',
    paste:
      '<table><thead><tr><th><p>AA</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dX</p></td></tr></tbody></table><h2>ding</h2><p></p>',
  },
  'heading start -> table first': {
    Enter:
      '<h2></h2><p></p><table><thead><tr><th><p>A</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    type: '<h2>X</h2><table><thead><tr><th><p>A</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    Backspace:
      '<h2></h2><table><thead><tr><th><p>A</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    paste:
      '<h2>X</h2><table><thead><tr><th><p>A</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
  },
  'heading middle -> table first': {
    Enter:
      '<h2>Hea</h2><p></p><table><thead><tr><th><p>A</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    type: '<h2>HeaX</h2><table><thead><tr><th><p>A</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    Backspace:
      '<h2>Hea</h2><table><thead><tr><th><p>A</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    paste:
      '<h2>HeaX</h2><table><thead><tr><th><p>A</p></th><th><p>BB</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
  },
  'heading middle -> table same row second': {
    Enter:
      '<h2>Hea</h2><p></p><table><thead><tr><th><p></p></th><th><p>B</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    type: '<h2>HeaX</h2><table><thead><tr><th><p></p></th><th><p>B</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    Backspace:
      '<h2>Hea</h2><table><thead><tr><th><p></p></th><th><p>B</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    paste:
      '<h2>HeaX</h2><table><thead><tr><th><p></p></th><th><p>B</p></th></tr></thead><tbody><tr><td><p>cc</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
  },
  'heading middle -> table next row first': {
    Enter:
      '<h2>Hea</h2><p></p><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p>c</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    type: '<h2>HeaX</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p>c</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    Backspace:
      '<h2>Hea</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p>c</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
    paste:
      '<h2>HeaX</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p>c</p></td><td><p>dd</p></td></tr></tbody></table><p>End</p>',
  },
  'heading middle -> table last cell': {
    Enter:
      '<h2>Hea</h2><p></p><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
    type: '<h2>HeaX</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
    Backspace:
      '<h2>Hea</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
    paste:
      '<h2>HeaX</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
  },
  'heading start -> table last cell': {
    Enter:
      '<h2></h2><p></p><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
    type: '<h2>X</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
    Backspace:
      '<h2></h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
    paste:
      '<h2>X</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
  },
  'cell -> cell': {
    Enter:
      '<table><thead><tr><th><p>A</p><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
    type: '<table><thead><tr><th><p>AX</p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
    Backspace:
      '<table><thead><tr><th><p>A</p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
    paste:
      '<table><thead><tr><th><p>AX</p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><p>d</p></td></tr></tbody></table><p>End</p>',
  },
  'heading start -> complex table list cell': {
    Enter:
      '<h2></h2><p></p><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><ul><li><p>i1</p></li><li><p>li2</p></li></ul></td></tr><tr><td><p>c3</p></td><td><p>d3</p></td></tr></tbody></table><p>End</p>',
    type: '<h2>X</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><ul><li><p>i1</p></li><li><p>li2</p></li></ul></td></tr><tr><td><p>c3</p></td><td><p>d3</p></td></tr></tbody></table><p>End</p>',
    Backspace:
      '<h2></h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><ul><li><p>i1</p></li><li><p>li2</p></li></ul></td></tr><tr><td><p>c3</p></td><td><p>d3</p></td></tr></tbody></table><p>End</p>',
    paste:
      '<h2>X</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p></p></td><td><ul><li><p>i1</p></li><li><p>li2</p></li></ul></td></tr><tr><td><p>c3</p></td><td><p>d3</p></td></tr></tbody></table><p>End</p>',
  },
  'heading middle -> complex table multi paragraph': {
    Enter:
      '<h2>Hea</h2><p></p><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p>2</p></td><td><ul><li><p>li1</p></li><li><p>li2</p></li></ul></td></tr><tr><td><p>c3</p></td><td><p>d3</p></td></tr></tbody></table><p>End</p>',
    type: '<h2>HeaX</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p>2</p></td><td><ul><li><p>li1</p></li><li><p>li2</p></li></ul></td></tr><tr><td><p>c3</p></td><td><p>d3</p></td></tr></tbody></table><p>End</p>',
    Backspace:
      '<h2>Hea</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p>2</p></td><td><ul><li><p>li1</p></li><li><p>li2</p></li></ul></td></tr><tr><td><p>c3</p></td><td><p>d3</p></td></tr></tbody></table><p>End</p>',
    paste:
      '<h2>HeaX</h2><table><thead><tr><th><p></p></th><th><p></p></th></tr></thead><tbody><tr><td><p>2</p></td><td><ul><li><p>li1</p></li><li><p>li2</p></li></ul></td></tr><tr><td><p>c3</p></td><td><p>d3</p></td></tr></tbody></table><p>End</p>',
  },
  'span whole table': {
    Enter: '<p>Bef</p><p>ter</p>',
    type: '<p>BefXter</p>',
    Backspace: '<p>Befter</p>',
    paste: '<p>BefXter</p>',
  },
  'span whole list': {
    Enter: '<p>Bef</p><p>ter</p>',
    type: '<p>BefXter</p>',
    Backspace: '<p>Befter</p>',
    paste: '<p>BefXter</p>',
  },
  'divider before|hr|tail': {
    Enter: '<p>Before</p><p></p><p>Tail</p>',
    type: '<p>BeforeX</p><p>Tail</p>',
    Backspace: '<p>Before</p><p>Tail</p>',
    paste: '<p>BeforeX</p><p>Tail</p>',
  },
  'divider bef|ore hr tail': {
    Enter: '<p>Bef</p><p></p><p>Tail</p>',
    type: '<p>BefX</p><p>Tail</p>',
    Backspace: '<p>Bef</p><p>Tail</p>',
    paste: '<p>BefX</p><p>Tail</p>',
  },
  'divider before hr ta|il': {
    Enter: '<p>Before</p><p></p><p>il</p>',
    type: '<p>BeforeX</p><p>il</p>',
    Backspace: '<p>Before</p><p>il</p>',
    paste: '<p>BeforeX</p><p>il</p>',
  },
  'atom inline formula mid': {
    Enter:
      '<p>before <span data-latex="x^2" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p><p> after</p>',
    type: '<p>before <span data-latex="x^2" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X after</p>',
    Backspace: '<p>before  after</p>',
    paste:
      '<p>before <span data-latex="x^2" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X after</p>',
  },
  'atom display formula': {
    Enter:
      '<p>before</p><p><span data-latex="y" data-display="yes" data-evaluate="no" data-type="inlineMath"></span></p><p></p><p>after</p>',
    type: '<p>before</p><p><span data-latex="y" data-display="yes" data-evaluate="no" data-type="inlineMath"></span>X</p><p>after</p>',
    Backspace: '<p>before</p><p></p><p>after</p>',
    paste:
      '<p>before</p><p><span data-latex="y" data-display="yes" data-evaluate="no" data-type="inlineMath"></span>X</p><p>after</p>',
  },
  'atom formula paragraph start': {
    Enter:
      '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p><p> after</p>',
    type: '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X after</p>',
    Backspace: '<p> after</p>',
    paste: '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X after</p>',
  },
  'atom formula paragraph end': {
    Enter:
      '<p>before <span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p><p></p>',
    type: '<p>before <span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X</p>',
    Backspace: '<p>before </p>',
    paste: '<p>before <span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X</p>',
  },
  'atom adjacent first formula': {
    Enter:
      '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p><p><span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p>',
    type: '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X<span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p>',
    Backspace: '<p><span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p>',
    paste:
      '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X<span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p>',
  },
  'atom adjacent second formula': {
    Enter:
      '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span><span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p><p></p>',
    type: '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span><span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X</p>',
    Backspace: '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span></p>',
    paste:
      '<p><span data-latex="a" data-display="no" data-evaluate="no" data-type="inlineMath"></span><span data-latex="b" data-display="no" data-evaluate="no" data-type="inlineMath"></span>X</p>',
  },
  'atom divider': {
    Enter: '<p>before</p><hr><p></p><p>after</p>',
    type: '<p>before</p><hr><p>X</p><p>after</p>',
    Backspace: '<p>before</p><p>after</p>',
    paste: '<p>before</p><hr><p>X</p><p>after</p>',
  },
  'atom image': {
    Enter: '<p>before</p><img class="note-image" src="data:image/png;base64,iVBORw0KGgo=" alt=""><p></p><p>after</p>',
    type: '<p>before</p><img class="note-image" src="data:image/png;base64,iVBORw0KGgo=" alt=""><p>X</p><p>after</p>',
    Backspace: '<p>before</p><p>after</p>',
    paste: '<p>before</p><img class="note-image" src="data:image/png;base64,iVBORw0KGgo=" alt=""><p>X</p><p>after</p>',
  },
}

const editors: Editor[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const editor of editors.splice(0)) editor.destroy()
})

function createEditor(content: string): Editor {
  const editor = new Editor({
    extensions: getDefaultExtensions(),
    content,
    editorProps: { handleScrollToSelection: () => true },
  })
  editors.push(editor)
  editor.view.dispatch(editor.state.tr)
  return editor
}

function settle(editor: Editor) {
  editor.view.dispatch(editor.state.tr)
}

function normalizeJSON(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, item) => (key === 'id' || key === 'data-toc-id' ? undefined : item)))
}

function normalizeHTML(html: string): string {
  return html.replace(/ (id|data-toc-id)="[^"]*"/g, '')
}

function findLocation(editor: Editor, [text, offset = 0, occurrence = 0]: Loc): number {
  let found = -1
  let seen = 0
  editor.state.doc.descendants((node, pos) => {
    if (found >= 0 || !node.isText || !node.text) return
    let start = 0
    for (;;) {
      const index = node.text.indexOf(text, start)
      if (index < 0) break
      if (seen === occurrence) {
        found = pos + index + offset
        return
      }
      seen += 1
      start = index + 1
    }
  })
  if (found < 0) throw new Error(`Text not found: ${text}`)
  return found
}

function findAtom(editor: Editor, atom: AtomLoc): number {
  let found = -1
  let index = 0
  editor.state.doc.descendants((node, pos) => {
    if (found >= 0 || node.type.name !== atom.type) return
    if (atom.latex !== undefined && node.attrs.latex !== atom.latex) return
    if (index === (atom.index ?? 0)) {
      found = pos
      return
    }
    index += 1
  })
  if (found < 0) throw new Error(`Atom not found: ${atom.type}`)
  return found
}

function selectCase(editor: Editor, testCase: Case) {
  if (testCase.atom) {
    editor.view.dispatch(
      editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, findAtom(editor, testCase.atom))),
    )
    return
  }
  if (!testCase.from || !testCase.to) throw new Error(`Missing selection for ${testCase.name}`)
  const from = findLocation(editor, testCase.from)
  const to = findLocation(editor, testCase.to)
  const selection = TextSelection.create(editor.state.doc, testCase.reverse ? to : from, testCase.reverse ? from : to)
  editor.view.dispatch(editor.state.tr.setSelection(selection))
}

function typeWithTextInput(editor: Editor, text: string) {
  const { from, to } = editor.state.selection
  const fallback = () => editor.state.tr.insertText(text)
  const handled = editor.view.someProp('handleTextInput', (handler) => handler(editor.view, from, to, text, fallback))
  if (!handled) editor.view.dispatch(fallback())
}

function perform(editor: Editor, op: Op | 'Delete') {
  if (op === 'type') {
    typeWithTextInput(editor, 'X')
    return
  }
  if (op === 'paste') {
    editor.view.pasteText('X', new Event('paste') as ClipboardEvent)
    return
  }
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: op, bubbles: true, cancelable: true }))
}

describe('SelectionInput', () => {
  it.each([
    ['MacIntel', 'ArrowRight', true, 'diagram', 'keep caret'],
    ['MacIntel', 'ArrowLeft', true, 'diagram', 'keep caret'],
    ['MacIntel', 'ArrowRight', true, 'paragraph', 'native'],
    ['MacIntel', 'ArrowLeft', true, 'paragraph', 'native'],
    ['MacIntel', 'ArrowRight', false, 'diagram', 'select diagram'],
    ['MacIntel', 'ArrowLeft', false, 'diagram', 'select diagram'],
    ['Linux x86_64', 'ArrowRight', true, 'diagram', 'select diagram'],
  ] as const)('%s %s (meta=%s) beside a %s: %s', (platform, key, metaKey, neighbor, expected) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    const editor = createEditor('<p>Before</p>' + (neighbor === 'diagram' ? DIAGRAM : '') + END)
    vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 })
    const right = key === 'ArrowRight'
    const pos = findLocation(editor, right ? ['Before', 6] : ['End', 0])
    editor.commands.setTextSelection(pos)
    const { selection, tr } = editor.state
    const event = new KeyboardEvent('keydown', {
      key,
      keyCode: right ? 39 : 37,
      metaKey,
      bubbles: true,
      cancelable: true,
    })
    editor.view.dom.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(expected !== 'native')
    if (expected === 'select diagram') {
      expect(editor.state.selection).toBeInstanceOf(NodeSelection)
      expect(editor.state.selection).toMatchObject({ node: { type: { name: 'mermaidBlock' } } })
      return
    }
    expect(editor.state.selection.eq(selection)).toBe(true)
    if (expected === 'keep caret') {
      typeWithTextInput(editor, 'X')
      expect(editor.state.doc.eq(tr.insertText('X', pos).doc)).toBe(true)
    }
  })

  it.each(
    cases.flatMap((testCase) =>
      (Object.keys(EXPECTED[testCase.name]) as Op[]).map((op) => [testCase.name, op, testCase] as const),
    ),
  )('%s %s edits, validates and undoes once', (_name, op, testCase) => {
    const editor = createEditor(testCase.html)
    settle(editor)
    const original = JSON.stringify(normalizeJSON(editor.getJSON()))
    selectCase(editor, testCase)

    perform(editor, op)
    settle(editor)

    const expected = EXPECTED[testCase.name][op]
    expect(normalizeHTML(editor.getHTML())).toBe(expected)
    expect(() => editor.state.doc.check()).not.toThrow()

    editor.commands.undo()
    settle(editor)
    expect(JSON.stringify(normalizeJSON(editor.getJSON()))).toBe(original)
  })

  describe.each([
    ['bullet list', '<ul><li>#</li></ul>'],
    ['ordered list', '<ol><li>#</li></ol>'],
    ['nested list', '<ul><li><p>outer</p><ul><li>#</li></ul></li></ul>'],
    ['table cell', TABLE.replace('<p>cc</p>', '#')],
    ['blockquote', '<blockquote>#</blockquote>'],
  ])('in %s', (_, container) => {
    const wrap = (content: string) => container.replace('#', content) + END
    const split = container.includes('<li>') ? '</li><li>' : ''
    describe.each([
      ['inline formula', 'inlineMath', X_MATH, 'in ', ' tail'],
      ['display formula', 'inlineMath', Y_MATH, '', ''],
      [
        'citation',
        'citation',
        '<span data-citation="" data-hash="abc" data-page="2" data-label="ref"></span>',
        'in ',
        ' tail',
      ],
      ['image', 'image', IMAGE, '', ''],
    ])('%s', (_, type, atom, before, after) => {
      it.each(['Enter', 'type', 'paste', 'Backspace', 'Delete'] as const)('%s edits and undoes once', (op) => {
        const image = type === 'image'
        const content = image ? '<p>in</p>' + atom : `<p>${before}${atom}${after}</p>`
        const editor = createEditor(wrap(content))
        const original = normalizeJSON(editor.getJSON())
        const pos = findAtom(editor, { type })
        editor.commands.setNodeSelection(pos)

        perform(editor, op)
        if (op === 'Enter') typeWithTextInput(editor, 'X')
        editor.state.doc.check()
        if (op === 'Backspace' || op === 'Delete') {
          expect(normalizeHTML(editor.getHTML())).toBe(wrap(content.replace(atom, '')))
        } else {
          const insertion = image ? '<p>X</p>' : op === 'Enter' ? `</p>${split}<p>X` : 'X'
          const expected = content.replace(atom, atom + insertion)
          expect(normalizeHTML(editor.getHTML())).toBe(wrap(expected))
        }
        editor.commands.undo()
        expect(normalizeJSON(editor.getJSON())).toEqual(original)
      })
    })
  })

  it.each<Case>([
    { name: 'one paragraph', html: '<p>before</p>', from: ['before', 2], to: ['before', 6] },
    { name: 'two paragraphs', html: '<p>before</p><p>after</p>', from: ['before', 2], to: ['after', 2] },
    { name: 'to the next paragraph start', html: '<p>before</p><p>after</p>', from: ['before'], to: ['after'] },
    {
      name: 'across a diagram',
      html: '<p>before</p>' + DIAGRAM + '<p>after</p>',
      from: ['before', 2],
      to: ['after', 2],
    },
    { name: 'across a divider', html: '<p>before</p><hr><p>after</p>', from: ['before', 2], to: ['after', 2] },
    { name: 'heading to list', html: H + LIST + END, from: ['Heading', 3], to: ['item one', 4] },
    CELLS,
  ])('links selected text on URL paste ($name) and undoes once', (target) => {
    const editor = createEditor(target.html)
    selectCase(editor, target)
    const { doc, selection, tr, schema } = editor.state
    const href = 'https://example.org'
    const expected = normalizeJSON(
      tr.addMark(selection.from, selection.to, schema.marks.link.create({ href })).doc.toJSON(),
    )

    editor.view.pasteText(href, new Event('paste') as ClipboardEvent)

    editor.state.doc.check()
    expect(normalizeJSON(editor.getJSON())).toEqual(expected)
    const html = editor.getHTML()
    expect(normalizeJSON(createEditor(html).getJSON())).toEqual(expected)
    expect(normalizeJSON(createEditor(markdownToEditorHtml(htmlToMarkdown(html))).getJSON())).toEqual(expected)
    editor.commands.undo()
    expect(normalizeJSON(editor.getJSON())).toEqual(normalizeJSON(doc.toJSON()))
  })

  it.each<Case>([
    { name: 'one paragraph', html: '<p>old</p><p>tail</p>', from: ['old'], to: ['old', 3] },
    { name: 'to the next paragraph start', html: '<p>old</p><p>tail</p>', from: ['old'], to: ['tail'] },
  ])('replaces selected text with a pasted URL and diagram ($name)', (target) => {
    const editor = createEditor(target.html)
    selectCase(editor, target)
    const before = editor.getJSON()
    editor.view.pasteHTML('<p>https://example.org</p>' + DIAGRAM + '<p></p>', new Event('paste') as ClipboardEvent)
    editor.state.doc.check()
    const { doc } = editor.state
    expect(doc.textContent).toMatch(/^https:\/\/example\.org.*tail$/s)
    expect(doc.child(1).toJSON()).toEqual(createEditor(DIAGRAM).state.doc.firstChild?.toJSON())
    editor.commands.undo()
    expect(editor.getJSON()).toEqual(before)
  })

  describe.each<Case>([
    { name: 'formula', html: `<p>in ${X_MATH} tail</p>` + END, atom: { type: 'inlineMath' } },
    { name: 'diagram', html: DIAGRAM + END, atom: { type: 'mermaidBlock' } },
    CELLS,
  ])('paste into $name', (target) => {
    it.each([
      ['plain text', 'plain'],
      ['HTML', 'bold'],
      ['VS Code Python', 'print(3)', 'python'],
      target.atom ? ['URL', 'https://example.com'] : ['VS Code Mermaid', 'graph LR\nA --> B', 'mermaid'],
    ])('inserts %s at the prepared caret and undoes once', (kind, text, language) => {
      const editor = createEditor(target.html)
      selectCase(editor, target)
      const { doc, selection } = editor.state
      const event = new Event('paste') as ClipboardEvent
      if (language) {
        const data: Record<string, string> = {
          'text/plain': text,
          'vscode-editor-data': JSON.stringify({ mode: language }),
        }
        Object.defineProperty(event, 'clipboardData', { value: { getData: (key: string) => data[key] ?? '' } })
      }
      if (kind === 'HTML') editor.view.pasteHTML(`<strong>${text}</strong>`, event)
      else editor.view.pasteText(text, event)

      editor.state.doc.check()
      const diagram = language === 'mermaid'
      const pos = diagram ? findAtom(editor, { type: 'mermaidBlock' }) : findLocation(editor, [text])
      if (selection instanceof NodeSelection) {
        expect(editor.state.doc.nodeAt(selection.from)?.toJSON()).toEqual(selection.node.toJSON())
        expect(pos).toBeGreaterThanOrEqual(selection.to)
        expect(editor.state.doc.textContent).toBe(
          target.name === 'formula' ? `in ${text} tailEnd` : selection.node.textContent + text + 'End',
        )
      } else {
        expect(editor.state.doc.textContent).toBe(`A${text}dEnd`)
        expect(editor.state.doc.firstChild?.type.name).toBe('noteTable')
      }
      const $pos = editor.state.doc.resolve(pos)
      if (kind === 'HTML') expect($pos.nodeAfter?.marks[0].type.name).toBe('bold')
      if (kind === 'URL') expect($pos.nodeAfter?.marks[0].attrs.href).toBe(text)
      if (diagram) expect($pos.nodeAfter?.attrs).toEqual({ source: text, language })
      if (language === 'python') {
        expect($pos.parent.type.name).toBe('codeBlock')
        expect($pos.parent.attrs.language).toBe('python')
      }
      editor.commands.undo()
      expect(editor.state.doc.toJSON()).toEqual(doc.toJSON())
    })
  })

  it('leaves the selected atom in place for an empty clipboard', () => {
    const editor = createEditor('<hr>' + END)
    editor.commands.setNodeSelection(0)
    const { doc, selection } = editor.state
    editor.view.pasteText('', new Event('paste') as ClipboardEvent)
    expect(editor.state.doc).toBe(doc)
    expect(editor.state.selection.eq(selection)).toBe(true)
  })

  it('keeps typing before the paste in a separate undo step', () => {
    const editor = createEditor(`<p>${X_MATH}</p>`)
    editor.commands.setNodeSelection(1)
    typeWithTextInput(editor, 'first')
    editor.commands.setNodeSelection(1)
    perform(editor, 'paste')
    expect(editor.state.doc.textContent).toBe('Xfirst')
    editor.commands.undo()
    expect(editor.state.doc.textContent).toBe('first')
  })

  it('preserves both endpoint tables and clears covered cells across thead, tbody and lists', () => {
    const editor = createEditor(COMPLEX + TABLE + COMPLEX + END)
    const from = findLocation(editor, ['li1', 2])
    const to = findLocation(editor, ['li2', 1, 1])
    editor.commands.setTextSelection({ from, to })
    perform(editor, 'Backspace')

    const first = COMPLEX.replace('li1', 'li').replace('<li><p>li2</p></li>', '').replace('c3', '').replace('d3', '')
    const last = COMPLEX.replace('H1', '')
      .replace('H2', '')
      .replace('<p>p1</p><p>p2</p>', '<p></p>')
      .replace('<li><p>li1</p></li>', '')
      .replace('li2', 'i2')
    expect(normalizeHTML(editor.getHTML())).toBe(first + last + END)
    expect(editor.state.selection.from).toBe(from)
    expect(editor.state.selection.empty).toBe(true)
    editor.state.doc.check()
    editor.commands.undo()
    expect(normalizeHTML(editor.getHTML())).toBe(COMPLEX + TABLE + COMPLEX + END)
  })

  it('merges text blocks inside one cell and splits at the original selection start on Enter', () => {
    const editor = createEditor(COMPLEX + END)
    const from = findLocation(editor, ['p1', 1])
    const to = findLocation(editor, ['p2', 1])
    editor.commands.setTextSelection({ from, to })
    perform(editor, 'Enter')
    expect(normalizeHTML(editor.getHTML())).toBe(COMPLEX.replace('<p>p1</p><p>p2</p>', '<p>p</p><p>2</p>') + END)
    expect(editor.state.selection.from).toBe(from + 2)
    editor.commands.undo()
    expect(normalizeHTML(editor.getHTML())).toBe(COMPLEX + END)
  })

  it('deletes selected atoms and cross-block text with Delete and modified Backspace', () => {
    for (const eventInit of [
      { key: 'Delete' },
      { key: 'Backspace', metaKey: true },
      { key: 'Backspace', altKey: true },
    ]) {
      const editor = createEditor(`<p>before</p><p>${A_MATH}</p><p>after</p>`)
      settle(editor)
      const original = JSON.stringify(normalizeJSON(editor.getJSON()))
      const atomPos = findAtom(editor, { type: 'inlineMath' })
      editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, atomPos)))
      editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { ...eventInit, bubbles: true, cancelable: true }))
      settle(editor)
      expect(normalizeHTML(editor.getHTML())).toBe('<p>before</p><p></p><p>after</p>')
      expect(() => editor.state.doc.check()).not.toThrow()
      editor.commands.undo()
      settle(editor)
      expect(JSON.stringify(normalizeJSON(editor.getJSON()))).toBe(original)

      const cross = createEditor(`<p>Before</p><hr><p>Tail</p>`)
      settle(cross)
      const crossOriginal = JSON.stringify(normalizeJSON(cross.getJSON()))
      const from = findLocation(cross, ['Before', 6])
      const to = findLocation(cross, ['Tail', 0])
      cross.view.dispatch(cross.state.tr.setSelection(TextSelection.create(cross.state.doc, from, to)))
      cross.view.dom.dispatchEvent(new KeyboardEvent('keydown', { ...eventInit, bubbles: true, cancelable: true }))
      settle(cross)
      expect(normalizeHTML(cross.getHTML())).toBe('<p>Before</p><p>Tail</p>')
      cross.commands.undo()
      settle(cross)
      expect(JSON.stringify(normalizeJSON(cross.getJSON()))).toBe(crossOriginal)
    }
  })

  it('inserts typed text once through keypress and direct beforeinput', () => {
    const editor = createEditor(H + LIST + END)
    settle(editor)
    const from = findLocation(editor, ['Heading', 0])
    const to = findLocation(editor, ['item one', 4])
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)))
    const keypress = new KeyboardEvent('keypress', { key: 'Y', bubbles: true, cancelable: true })
    Object.defineProperty(keypress, 'charCode', { value: 89 })
    editor.view.dom.dispatchEvent(keypress)
    settle(editor)
    expect(normalizeHTML(editor.getHTML())).toContain('<h2>Y one</h2>')

    const direct = createEditor(`<p>before</p><p>${Y_MATH}</p><p>after</p>`)
    settle(direct)
    const atomPos = findAtom(direct, { type: 'inlineMath' })
    direct.view.dispatch(direct.state.tr.setSelection(NodeSelection.create(direct.state.doc, atomPos)))
    const beforeinput = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: '你',
    })
    direct.view.dom.dispatchEvent(beforeinput)
    settle(direct)
    expect(beforeinput.defaultPrevented).toBe(true)
    expect(normalizeHTML(direct.getHTML())).toContain('data-latex="y"')
    expect(normalizeHTML(direct.getHTML())).toContain('></span>你</p>')
    expect(direct.state.doc.textContent).toBe('before你after')
  })

  it('writes the clipboard before applying the cross-block deletion on cut', () => {
    const editor = createEditor(H + TABLE + END)
    settle(editor)
    const original = JSON.stringify(normalizeJSON(editor.getJSON()))
    const from = findLocation(editor, ['Heading', 3])
    const to = findLocation(editor, ['AA', 1])
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)))
    const stored: Record<string, string> = {}
    const event = new Event('cut', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', {
      value: {
        clearData: () => undefined,
        setData: (type: string, value: string) => {
          stored[type] = value
        },
      },
    })
    editor.view.dom.dispatchEvent(event)
    settle(editor)
    expect(event.defaultPrevented).toBe(true)
    expect(stored['text/plain']).toContain('ding')
    expect(stored['text/html']).toContain('<h2')
    expect(normalizeHTML(editor.getHTML())).toBe(EXPECTED['heading middle -> table first'].Backspace)
    expect(() => editor.state.doc.check()).not.toThrow()
    editor.commands.undo()
    settle(editor)
    expect(JSON.stringify(normalizeJSON(editor.getJSON()))).toBe(original)
  })

  it('prepares atom and cross-block selections on compositionstart', () => {
    const editor = createEditor(`<p>Before</p><hr><p>Tail</p>`)
    settle(editor)
    const from = findLocation(editor, ['Before', 6])
    const to = findLocation(editor, ['Tail', 0])
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)))
    editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    expect(normalizeHTML(editor.getHTML())).toBe('<p>Before</p><p>Tail</p>')
    expect(editor.state.selection.empty).toBe(true)
  })

  it('returns false from deleteSelectionInput for selection kinds outside the rules', () => {
    const editor = createEditor('<p>alpha beta</p>')
    settle(editor)
    const from = findLocation(editor, ['alpha beta', 0])
    const to = findLocation(editor, ['alpha beta', 5])
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)))
    const tr = editor.state.tr
    expect(deleteSelectionInput(tr)).toBe(false)
    expect(tr.steps).toHaveLength(0)
  })
})
