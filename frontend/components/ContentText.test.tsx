import { render } from '@testing-library/react'
import { assert, describe, expect, it } from 'vitest'
import { collectRenderedText, rangeForOffsets } from '@/pages/HtmlNotes/renderedText'
import { ContentText } from './ContentText'

describe('ContentText', () => {
  it.each([
    ['请解释这个标题里的骨字。', '人体の骨格構造と関節運動', 'zh-CN'],
    ['请帮我翻译下面这句日语。', 'これは何の骨ですか？', 'ja'],
  ])('marks only the paragraph in %s / %s that differs from the whole', (zh, ja, language) => {
    const text = [zh, '骨', ja].join('\n\n')
    const { container } = render(<ContentText text={text} />)
    expect(container.textContent).toBe(text)
    expect(container.children).toHaveLength(1)
    expect(container.firstElementChild).toHaveAttribute('lang', language)
    expect(container.firstElementChild?.textContent).toBe(language === 'ja' ? ja : zh)
  })

  it.each(['请解释这个标题里的骨字。', 'これは何の骨ですか？\n骨\n関節の構造'])(
    'keeps a single text node when all paragraphs inherit the language of %s',
    (text) => {
      const { container } = render(<ContentText text={text} />)
      expect(container.childNodes).toHaveLength(1)
      expect(container.firstChild?.nodeValue).toBe(text)
    },
  )

  it('preserves selections and character offsets across language and line boundaries', () => {
    const text = '\n请解释这个标题里的骨字。\r\n\r\n人体の骨格構造と関節運動\r骨\n'
    const { container } = render(
      <>
        <p>{text}</p>
        <p>
          <ContentText text={text} />
        </p>
      </>,
    )
    const [plain, marked] = container.querySelectorAll('p')
    const read = (root: HTMLElement) => {
      const range = document.createRange()
      range.selectNodeContents(root)
      const selection = window.getSelection()
      assert.isNotNull(selection)
      selection.removeAllRanges()
      selection.addRange(range)
      const selected = selection.toString()
      selection.removeAllRanges()
      const rendered = collectRenderedText(root)
      assert.isNotNull(rendered)
      const slice = rangeForOffsets(rendered, 3, text.length - 2)
      return [root.textContent, range.toString(), selected, slice?.toString()]
    }
    const original = read(plain)
    expect(original).toEqual([text, text, text, text.slice(3, -2)])
    expect(read(marked)).toEqual(original)
  })
})
