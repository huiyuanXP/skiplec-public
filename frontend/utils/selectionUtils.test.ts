import { describe, it, expect } from 'vitest'
import { markdownToHtml } from './markdownConverter'
import {
  getImageDescription,
  noteSelectionHtml,
  processSelectionWithImages,
  selectionHtmlToMarkdownWithDescriptions,
  ImageDescriptions,
} from './selectionUtils'

describe('noteSelectionHtml', () => {
  const table = '<table><tbody><tr><td>甲行</td><td>111</td></tr><tr><td>乙行</td><td>222</td></tr></tbody></table>'

  function select(html: string, selector: string, end: number) {
    const root = document.createElement('div')
    root.innerHTML = html
    const elements = root.querySelectorAll(selector)
    const range = document.createRange()
    range.setStart(elements[0].firstChild!, 0)
    const last = elements[end].lastChild as Text
    range.setEnd(last, last.length)
    return range
  }

  it.each([
    ['unordered list', '<ul><li>苹果派</li><li>香蕉船</li></ul>', 'li', 1, '- 苹果派\n- 香蕉船'],
    ['ordered list', '<ol><li>一</li><li>二</li><li>三</li></ol>', 'li', 2, '1. 一\n2. 二\n3. 三'],
    ['two body rows', table, 'td', 3, '| 甲行 | 111 |\n| --- | --- |\n| 乙行 | 222 |'],
    ['one body row', table, 'td', 1, '| 甲行 | 111 |\n| --- | --- |'],
    ['one cell', table, 'td', 0, '甲行'],
  ] as const)('preserves the structure of a selection within %s', (_, source, selector, end, expected) => {
    const html = noteSelectionHtml(select(source, selector, end))
    expect(selectionHtmlToMarkdownWithDescriptions(html, { slides: null, frames: null })).toBe(expected)
  })

  it('restores each range with its own list or table ancestors', () => {
    const list = '<ul><li>A</li><li>B</li></ul>'
    const html = noteSelectionHtml(select(list, 'li', 1), select(table, 'td', 1))
    expect(html).toContain(list)
    expect(html).toContain('<table><thead><tr><td>甲行</td><td>111</td></tr></thead>')
    expect(html).not.toContain('乙行')
  })

  it('keeps pre and code around a selection inside a highlighted token', () => {
    const range = select('<pre><code class="language-sh">cd <span>  $HOME</span></code></pre>', 'span', 0)
    expect(noteSelectionHtml(range)).toBe('<pre><code class="language-sh">  $HOME</code></pre>')
  })

  it('fences a whole code block selected with surrounding prose', () => {
    const range = select('<p>Start</p><pre><code class="language-sh">  $HOME</code></pre><p>End</p>', 'p', 1)
    expect(selectionHtmlToMarkdownWithDescriptions(noteSelectionHtml(range), { slides: null, frames: null }))
      .toBe('Start\n\n```sh\n  $HOME\n```\n\nEnd')
  })
})

describe('noteSelectionHtml table columns', () => {
  function copy(from: string, to: string) {
    const root = document.createElement('div')
    root.innerHTML = `<table>
      <thead><tr><th>项</th><th>值</th></tr></thead>
      <tbody>
        <tr><td>甲</td><td>111</td></tr>
        <tr><td>乙</td><td><img src="slides_img/page_001.png" alt="示意图" title="Title 1"></td></tr>
        <tr><td>丙</td><td>333</td></tr>
      </tbody>
    </table><p>表后段落</p>`
    const elements = Array.from(root.querySelectorAll('th, td, p'))
    const text = (value: string) => elements.find((element) => element.textContent === value)!.firstChild!
    const range = document.createRange()
    range.setStart(text(from), 0)
    range.setEnd(text(to), to.length)
    return selectionHtmlToMarkdownWithDescriptions(noteSelectionHtml(range), { slides: null, frames: null })
  }

  it('keeps the image and last cell when Markdown copied from the second column is parsed again', () => {
    const markdown = copy('111', '333')
    expect(markdown.split('\n')[0]).toBe('|  | 111 |')
    expect(markdown).not.toContain('甲')
    const parsed = document.createElement('div')
    parsed.innerHTML = markdownToHtml(markdown)
    const image = parsed.querySelector('tbody tr:first-child td:nth-child(2) img')
    expect(image?.getAttribute('src')).toBe('slides_img/page_001.png')
    expect(image?.getAttribute('title')).toBe('Title 1')
    expect(parsed.querySelector('tbody tr:last-child td:nth-child(2)')?.textContent).toBe('333')
  })

  it('keeps the starting column in a partial table header', () => {
    expect(copy('值', '111')).toBe('|  | 值 |\n| --- | --- |\n| 甲 | 111 |')
  })

  it('keeps the starting column when the selection ends after the table', () => {
    const markdown = copy('111', '表后段落')
    expect(markdown.startsWith('|  | 111 |\n| --- | --- |')).toBe(true)
    expect(markdown).toContain('| 丙 | 333 |\n\n表后段落')
  })

  it('keeps just the two selected cells within one row', () => {
    const root = document.createElement('div')
    root.innerHTML = '<table><tr><td>甲</td><td>乙</td><td>丙</td></tr></table>'
    const row = root.querySelector('tr')!
    const range = document.createRange()
    range.setStart(row, 1)
    range.setEnd(row, 3)
    expect(noteSelectionHtml(range)).toContain('<tr><td>乙</td><td>丙</td></tr>')
  })

  it('adds empty header cells when the range starts on the row itself', () => {
    const root = document.createElement('div')
    root.innerHTML =
      '<table><thead><tr><th>A</th><th>B</th><th>C</th></tr></thead><tbody><tr><td>D</td></tr></tbody></table>'
    const range = document.createRange()
    range.setStart(root.querySelector('tr')!, 2)
    range.setEndAfter(root.querySelector('td')!)
    expect(noteSelectionHtml(range)).toContain('<tr><th></th><th></th><th>C</th></tr>')
  })

  it('keeps the starting column when the selection ends in the first cell of the next row', () => {
    expect(copy('111', '乙')).toBe('|  | 111 |\n| --- | --- |\n| 乙 |')
  })
})

describe('getImageDescription', () => {
  const descriptions: ImageDescriptions = {
    slides: {
      page_001: { brief_summary: 'Title slide with course name' },
      page_002: { brief_summary: 'Agenda for today' },
    },
    frames: {
      frame_01_30: { brief_summary: 'Instructor at whiteboard' },
      frame_02_00: { brief_summary: 'Diagram of neural network' },
    },
  }

  const baseUrl = '/api/html_notes/task/note-1/file/'

  it.each([
    'slides_img/page_001.png',
    `${baseUrl}slides_img/page_001.png?raw=1`,
    `https://example.org${baseUrl}slides_img/page_001.png#slide`,
  ])('finds the current note summary for %s', (src) => {
    expect(getImageDescription(src, { ...descriptions, baseUrl })).toBe('Title slide with course name')
  })

  it('keeps summaries scoped to the current task', () => {
    const other = '/api/html_notes/task/note-2/file/slides_img/page_001.png'
    expect(getImageDescription(other, { ...descriptions, baseUrl })).toBeNull()
  })

  it('returns description for slides_img folder with PNG', () => {
    expect(getImageDescription('slides_img/page_001.png', descriptions)).toBe('Title slide with course name')
  })

  it('returns description for slides_img folder with JPG', () => {
    expect(getImageDescription('slides_img/page_002.jpg', descriptions)).toBe('Agenda for today')
  })

  it('returns description for frames folder', () => {
    expect(getImageDescription('frames/frame_01_30.jpg', descriptions)).toBe('Instructor at whiteboard')
  })

  it('returns description for frames folder with different extension', () => {
    expect(getImageDescription('frames/frame_02_00.png', descriptions)).toBe('Diagram of neural network')
  })

  it('returns null for unknown folder', () => {
    expect(getImageDescription('other_folder/image.png', descriptions)).toBeNull()
  })

  it('returns null for src without folder (no slash)', () => {
    expect(getImageDescription('image.png', descriptions)).toBeNull()
  })

  it('returns null when descriptions.slides is null', () => {
    const noSlides: ImageDescriptions = { slides: null, frames: null }
    expect(getImageDescription('slides_img/page_001.png', noSlides)).toBeNull()
  })

  it('returns null when descriptions.frames is null', () => {
    const noFrames: ImageDescriptions = { slides: null, frames: null }
    expect(getImageDescription('frames/frame_01_30.jpg', noFrames)).toBeNull()
  })

  it('returns null for non-matching key within folder', () => {
    expect(getImageDescription('slides_img/nonexistent.png', descriptions)).toBeNull()
  })

  it('handles nested paths by using last segment as filename', () => {
    expect(getImageDescription('slides_img/subdir/page_001.png', descriptions)).toBe('Title slide with course name')
  })

  it('handles WEBP extension', () => {
    expect(getImageDescription('slides_img/page_001.webp', descriptions)).toBe('Title slide with course name')
  })

  it('handles case-insensitive extension matching', () => {
    expect(getImageDescription('slides_img/page_001.PNG', descriptions)).toBe('Title slide with course name')
  })
})

describe('processSelectionWithImages', () => {
  const descriptions: ImageDescriptions = {
    slides: {
      page_001: { brief_summary: 'Title slide' },
      page_007: { brief_summary: 'Optimization objective chart' },
    },
    frames: {
      frame_01_30: { brief_summary: 'Instructor' },
    },
  }

  it('returns plain text and html when no images present', () => {
    const html = '<p>Hello world</p>'
    const plainText = 'Hello world'
    const result = processSelectionWithImages(html, plainText, descriptions)
    expect(result.html).toBe(html)
    expect(result.text).toBe(plainText)
  })

  it('appends image description for slides image', () => {
    const html = '<p>Text</p><img src="slides_img/page_001.png" alt="slide">'
    const plainText = 'Text'
    const result = processSelectionWithImages(html, plainText, descriptions)
    expect(result.text).toBe('Text\n\n[Image: Title slide]')
    expect(result.html).toBe(html)
  })

  it('appends image description for frames image', () => {
    const html = '<img src="frames/frame_01_30.jpg">'
    const plainText = ''
    const result = processSelectionWithImages(html, plainText, descriptions)
    expect(result.text).toBe('\n\n[Image: Instructor]')
  })

  it('handles multiple images', () => {
    const html = '<img src="slides_img/page_001.png"><img src="frames/frame_01_30.jpg">'
    const plainText = 'Some text'
    const result = processSelectionWithImages(html, plainText, descriptions)
    expect(result.text).toBe('Some text\n\n[Image: Title slide]\n[Image: Instructor]')
  })

  it('ignores images without matching descriptions', () => {
    const html = '<img src="other/unknown.png">'
    const plainText = 'Some text'
    const result = processSelectionWithImages(html, plainText, descriptions)
    expect(result.text).toBe('Some text')
  })

  it('handles mixed known and unknown images', () => {
    const html = '<img src="slides_img/page_001.png"><img src="other/unknown.png">'
    const plainText = 'Text'
    const result = processSelectionWithImages(html, plainText, descriptions)
    expect(result.text).toBe('Text\n\n[Image: Title slide]')
  })

  it('preserves original HTML in returned html field', () => {
    const html = '<p>Hello <strong>bold</strong></p><img src="slides_img/page_001.png">'
    const result = processSelectionWithImages(html, 'Hello bold', descriptions)
    expect(result.html).toBe(html)
  })

  it('handles empty descriptions', () => {
    const emptyDescs: ImageDescriptions = { slides: null, frames: null }
    const html = '<img src="slides_img/page_001.png">'
    const result = processSelectionWithImages(html, 'Text', emptyDescs)
    expect(result.text).toBe('Text')
  })

  it('handles img tags with double quotes in src', () => {
    const html = '<img src="slides_img/page_001.png" alt="test">'
    const result = processSelectionWithImages(html, 'Text', descriptions)
    expect(result.text).toBe('Text\n\n[Image: Title slide]')
  })

  it('handles img tags with single quotes in src', () => {
    const html = "<img src='slides_img/page_001.png' alt='test'>"
    const result = processSelectionWithImages(html, 'Text', descriptions)
    expect(result.text).toBe('Text\n\n[Image: Title slide]')
  })

  it('appends description when citation capsule is selected', () => {
    const html = '<button class="citation-pill" data-citation-page="7">p.7</button>'
    const result = processSelectionWithImages(html, 'p.7', descriptions)
    expect(result.text).toBe('p.7\n\n[Image: Optimization objective chart]')
  })
})

describe('selectionHtmlToMarkdownWithDescriptions', () => {
  const descriptions: ImageDescriptions = {
    slides: {
      page_001: { brief_summary: 'Title slide' },
    },
    frames: {
      frame_01_30: { brief_summary: 'Instructor' },
    },
  }

  it('converts selection html to markdown and appends image descriptions', () => {
    const html = '<p>Hello <strong>world</strong></p><img src="slides_img/page_001.png" alt="slide">'
    const markdown = selectionHtmlToMarkdownWithDescriptions(html, descriptions)
    expect(markdown).toBe('Hello **world**\n\n![slide](slides_img/page_001.png)\n\n[Image: Title slide]')
  })

  it('includes citation capsule text in markdown and appends mapped description', () => {
    const html = '<p>Ref <button class="citation-pill" data-citation-page="1">p.1</button></p>'
    const markdown = selectionHtmlToMarkdownWithDescriptions(html, descriptions)
    expect(markdown).toBe('Ref p.1\n\n[Image: Title slide]')
  })

  it('writes a drawn diagram as its Mermaid source', () => {
    const html = '<div data-mermaid-source="graph TD\nA--&gt;B"><svg><text>A</text></svg></div><p>End</p>'
    const markdown = selectionHtmlToMarkdownWithDescriptions(html, descriptions)
    expect(markdown).toBe('```mermaid\ngraph TD\nA-->B\n```\n\nEnd')
  })
})
