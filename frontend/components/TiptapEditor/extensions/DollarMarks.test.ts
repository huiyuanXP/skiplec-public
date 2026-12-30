import { afterEach, describe, expect, it } from 'vitest'
import { Editor, getSchema } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { getDefaultExtensions } from '.'

let editor: Editor | null = null

function createEditor(content: string): Editor {
  const element = document.body.appendChild(document.createElement('div'))
  editor = new Editor({ element, extensions: getDefaultExtensions(), content })
  return editor
}

afterEach(() => {
  editor?.destroy()
  editor = null
  document.body.innerHTML = ''
})

describe('mark order', () => {
  it('sorts both dollar marks after every formatting mark', () => {
    const order = Object.keys(getSchema(getDefaultExtensions()).marks)
    for (const dollar of ['escapedDollar', 'mathSource']) {
      for (const formatting of ['bold', 'italic', 'link', 'underline', 'strike', 'code']) {
        expect(order.indexOf(dollar)).toBeGreaterThan(order.indexOf(formatting))
      }
    }
  })
})

describe.each([
  ['escapedDollar', 'data-escaped-dollar'],
  ['mathSource', 'data-math-source'],
])('%s', (name, attribute) => {
  const mark = (text: string) => `<span ${attribute}="">${text}</span>`

  it('round-trips its HTML', () => {
    const html = `<p>价格 ${mark('$')}5 元</p>`
    const e = createEditor(html)
    expect(e.getHTML()).toBe(html)
    expect(e.getJSON().content?.[0].content?.[1].marks?.map((item) => item.type)).toEqual([name])
  })

  describe.each([
    ['bold', '<strong>价格 MARK5 元</strong>', 'strong'],
    ['italic', '<em>价格 MARK5 元</em>', 'em'],
    ['underline', '<u>价格 MARK5 元</u>', 'u'],
    ['strike', '<s>价格 MARK5 元</s>', 's'],
    ['link', '<a href="https://example.com">价格 MARK5 元</a>', 'a'],
  ])('inside %s', (_label, template, wrapperTag) => {
    it('keeps the outer element in one piece around the mark', () => {
      const e = createEditor(`<p>${template.replace('MARK', mark('$'))}</p>`)
      const root = document.createElement('div')
      root.innerHTML = e.getHTML()

      expect(root.querySelectorAll(wrapperTag)).toHaveLength(1)
      const wrapper = root.querySelector(wrapperTag)!
      expect(wrapper.textContent).toBe('价格 $5 元')
      expect(wrapper.querySelector(`span[${attribute}]`)?.textContent).toBe('$')
    })
  })

  it('leaves text typed after the mark unmarked', () => {
    const e = createEditor(`<p>价格 ${mark('$')}</p>`)
    e.view.dispatch(e.state.tr.setSelection(TextSelection.atEnd(e.state.doc)))
    e.view.dispatch(e.state.tr.insertText('5'))
    expect(e.getHTML()).toBe(`<p>价格 ${mark('$')}5</p>`)
  })

  it('is removed when the run becomes inline code', () => {
    const e = createEditor(`<p>价格 ${mark('$')}5 元</p>`)
    e.commands.selectAll()
    e.commands.setMark('code')
    expect(e.getHTML()).toBe('<p><code>价格 $5 元</code></p>')
  })
})
