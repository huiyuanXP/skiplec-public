import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/react'
import { EditorFormattingToolbar } from './EditorFormattingToolbar'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => params[name] ?? '') : key,
  }),
}))

vi.mock('./EditorToolbar', () => ({
  EditorToolbar: () => <div role="toolbar" aria-label="Formatting" />,
}))

function makeEditor() {
  const dom = document.createElement('div')
  return { dom, editor: { view: { dom } } as unknown as Editor }
}

describe('EditorFormattingToolbar', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('merges font size controls into the formatting popover and applies changes to the editor', async () => {
    const user = userEvent.setup()
    const { editor, dom } = makeEditor()
    render(<EditorFormattingToolbar editor={editor} />)
    expect(dom.style.fontSize).toBe('15px')
    const trigger = screen.getByRole('button', { name: 'Formatting' })
    await user.click(trigger)
    expect(screen.getByRole('group', { name: 'Font size' })).toHaveTextContent('Font size 15px')
    await user.click(screen.getByRole('button', { name: 'Increase font size' }))
    expect(dom.style.fontSize).toBe('16px')
    expect(window.localStorage.getItem('skiplec.note.fontSize')).toBe('16')
    expect(screen.getByRole('group', { name: 'Font size' })).toHaveTextContent('Font size 16px')
    await user.click(screen.getByRole('button', { name: 'Decrease font size' }))
    await user.click(screen.getByRole('button', { name: 'Decrease font size' }))
    expect(dom.style.fontSize).toBe('14px')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('group', { name: 'Font size' })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('restores the saved font size and stops at the bounds', async () => {
    window.localStorage.setItem('skiplec.note.fontSize', '22')
    const user = userEvent.setup()
    const { editor, dom } = makeEditor()
    render(<EditorFormattingToolbar editor={editor} />)
    expect(dom.style.fontSize).toBe('22px')
    await user.click(screen.getByRole('button', { name: 'Formatting' }))
    expect(screen.getByRole('button', { name: 'Increase font size' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Decrease font size' }))
    expect(screen.getByRole('button', { name: 'Increase font size' })).toBeEnabled()
  })
})
