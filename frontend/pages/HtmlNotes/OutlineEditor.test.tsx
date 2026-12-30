import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dragClickGuardLifted } from '../../test/dragClickGuard'
import { setTestLanguage } from '../../test/localeI18n'
import type { OutlineChapterDoc, OutlineDoc } from '../../services/api'
import { OutlineEditor } from './OutlineEditor'

vi.mock('react-i18next', async () => (await import('../../test/localeI18n')).keyLabelMock)

const chapter = (id: number, title: string, slides: number[], extra: Partial<OutlineChapterDoc> = {}) => ({
  id,
  title,
  summary: '',
  slide_keys: slides.map((n) => `aaaa0000_${String(n).padStart(3, '0')}`),
  context_keys: [],
  time_range: null,
  max_chars: 3000,
  refers_to: [],
  ...extra,
})

const outline = (): OutlineDoc => ({
  lecture_title: 'Linear Algebra',
  summary: '',
  glossary: [],
  chapters: [
    chapter(1, 'Vectors', [1, 2, 3, 4], { time_range: [0, 600] }),
    chapter(2, 'Matrices', [5, 6], { time_range: [600, 1200] }),
    chapter(3, 'Eigen', [7], { time_range: [1200, 1500] }),
  ],
  skipped_keys: [],
})

const rows = () => within(screen.getByRole('list', { name: 'Outline' })).getAllByRole('listitem')
const titles = () => rows().map((row) => (within(row).getByLabelText('Chapter title') as HTMLInputElement).value)
const row = (title: string) =>
  rows().find((r) => (within(r).getByLabelText('Chapter title') as HTMLInputElement).value === title)!

function setup(extra: Partial<React.ComponentProps<typeof OutlineEditor>> = {}) {
  const onSubmit = vi.fn()
  render(<OutlineEditor outline={outline()} onSubmit={onSubmit} {...extra} />)
  return { onSubmit }
}

const lastSubmitted = (onSubmit: ReturnType<typeof vi.fn>): OutlineDoc => onSubmit.mock.calls.at(-1)![0]

function layoutRows() {
  // jsdom has no layout.
  const list = screen.getByRole('list', { name: 'Outline' })
  vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 172))
  rows().forEach((item, index) => {
    vi.spyOn(item, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, index * 60, 500, 52))
  })
}

async function dragLastToFirst(target = within(rows()[2]).getByText('1 slide')) {
  const user = userEvent.setup()
  layoutRows()
  await user.pointer([
    { keys: '[MouseLeft>]', target, coords: { x: 20, y: 146 } },
    { coords: { x: 20, y: 136 } },
    { coords: { x: 30, y: 26 } },
  ])
  return user
}

describe('OutlineEditor', () => {
  afterEach(dragClickGuardLifted)

  it('lists every chapter as an editable title with its slide count and recording range', () => {
    setup()
    expect(titles()).toEqual(['Vectors', 'Matrices', 'Eigen'])
    expect(within(row('Vectors')).getByText('4 slides')).toBeInTheDocument()
    expect(within(row('Vectors')).getByText('00:00–10:00')).toBeInTheDocument()
    expect(within(row('Eigen')).getByText('1 slide')).toBeInTheDocument()
  })

  it('renames a chapter and submits the edited outline', () => {
    const { onSubmit } = setup()
    fireEvent.change(within(row('Matrices')).getByLabelText('Chapter title'), { target: { value: 'Linear maps' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))

    expect(lastSubmitted(onSubmit).chapters.map((c) => c.title)).toEqual(['Vectors', 'Linear maps', 'Eigen'])
  })

  it('renames the lecture', () => {
    const { onSubmit } = setup()
    fireEvent.change(screen.getByLabelText('Lecture title'), { target: { value: 'LA 101' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))

    expect(lastSubmitted(onSubmit).lecture_title).toBe('LA 101')
  })

  it('moves chapters with the up and down buttons and disables them at the ends', () => {
    setup()
    fireEvent.click(within(row('Eigen')).getByRole('button', { name: 'Move chapter up' }))
    expect(titles()).toEqual(['Vectors', 'Eigen', 'Matrices'])
    fireEvent.click(within(row('Vectors')).getByRole('button', { name: 'Move chapter down' }))
    expect(titles()).toEqual(['Eigen', 'Vectors', 'Matrices'])
    expect(within(row('Eigen')).getByRole('button', { name: 'Move chapter up' })).toBeDisabled()
    expect(within(row('Matrices')).getByRole('button', { name: 'Move chapter down' })).toBeDisabled()
  })

  it('moves the row containing the edited input with the row and restores the order on Escape', async () => {
    setup()
    const moving = row('Eigen')
    const input = within(moving).getByLabelText('Chapter title')
    fireEvent.change(input, { target: { value: 'Eigenvalues' } })

    const user = await dragLastToFirst()
    expect(moving.style.transform).toContain('-120px')
    expect(row('Vectors').style.transform).toContain('60px')
    expect(moving).toContainElement(input)
    expect(screen.getAllByLabelText('Chapter title')).toHaveLength(3)

    await user.keyboard('{Escape}')
    await user.pointer('[/MouseLeft]')
    expect(moving.style.transform).toBe('')
    expect(titles()).toEqual(['Vectors', 'Matrices', 'Eigenvalues'])
  })

  it('reorders by dropping a whole row over another chapter', async () => {
    setup()
    const user = await dragLastToFirst()
    await user.pointer('[/MouseLeft]')
    expect(titles()).toEqual(['Eigen', 'Vectors', 'Matrices'])
  })

  it.each([1, 2])('drops on the final frame after %i pointer move(s)', async (moves) => {
    setup()
    layoutRows()
    const user = userEvent.setup()
    const target = within(rows()[2]).getByText('1 slide')
    await user.pointer({ keys: '[MouseLeft>]', target, coords: { x: 20, y: 146 } })
    if (moves === 2) await user.pointer({ coords: { x: 20, y: 86 } })
    const position = { clientX: 20, clientY: 26, bubbles: true }
    act(() => {
      target.dispatchEvent(new MouseEvent('mousemove', position))
    })
    act(() => {
      target.dispatchEvent(new MouseEvent('pointerup', position))
      target.dispatchEvent(new MouseEvent('mouseup', position))
    })
    expect(titles()).toEqual(['Eigen', 'Vectors', 'Matrices'])
  })

  it('keeps the original order when released outside the list', async () => {
    setup()
    const user = await dragLastToFirst()
    await user.pointer([{ target: document.body, coords: { x: 520, y: 26 } }, '[/MouseLeft]'])
    expect(titles()).toEqual(['Vectors', 'Matrices', 'Eigen'])
  })

  it('leaves pointer gestures inside the title input and action buttons to their controls', async () => {
    setup()
    layoutRows()
    const input = within(row('Eigen')).getByLabelText('Chapter title')
    const user = await dragLastToFirst(input)
    await user.pointer('[/MouseLeft]')
    expect(input).toHaveFocus()
    expect(titles()).toEqual(['Vectors', 'Matrices', 'Eigen'])

    const deleteButton = within(row('Eigen')).getByRole('button', { name: 'Delete chapter' })
    fireEvent.mouseDown(deleteButton, { button: 0, clientX: 20, clientY: 146 })
    fireEvent.mouseMove(document, { clientX: 20, clientY: 26 })
    fireEvent.mouseUp(document, { clientX: 20, clientY: 26 })
    expect(titles()).toEqual(['Vectors', 'Matrices', 'Eigen'])
  })

  it('does not move locked chapters by pointer or Alt+Arrow', async () => {
    setup({ submitting: true })
    layoutRows()
    const target = within(rows()[2]).getByText('1 slide')
    const user = userEvent.setup()
    await user.pointer([{ keys: '[MouseLeft>]', target, coords: { x: 20, y: 146 } }, { coords: { x: 20, y: 26 } }])
    await user.pointer('[/MouseLeft]')
    fireEvent.keyDown(rows()[0], { key: 'ArrowDown', altKey: true })
    expect(titles()).toEqual(['Vectors', 'Matrices', 'Eigen'])
  })

  it('moves a chapter with Alt+Arrow Up and announces the new position', async () => {
    const { onSubmit } = setup()
    const user = userEvent.setup()
    within(row('Eigen')).getByRole('button', { name: 'Move chapter up' }).focus()
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}')
    expect(titles()).toEqual(['Vectors', 'Eigen', 'Matrices'])
    expect(screen.getByText('Moved Eigen to position 2 of 3')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Start generating' }))
    const [vectors, matrices, eigen] = outline().chapters
    expect(lastSubmitted(onSubmit).chapters).toEqual([vectors, eigen, matrices])
  })

  it('announces a blank chapter title in Chinese when moved by keyboard', () => {
    setTestLanguage('zh')
    setup()
    fireEvent.change(screen.getByDisplayValue('Eigen'), { target: { value: '' } })
    fireEvent.keyDown(screen.getAllByRole('button', { name: '上移章节' })[2], { key: 'ArrowUp', altKey: true })
    expect(screen.getByText('已将“章节”移到第 2 位，共 3 位')).toHaveAttribute('aria-live', 'polite')
  })

  it('moves a row after a 400ms touch hold and ignores a short touch', async () => {
    setup()
    layoutRows()
    const target = within(rows()[2]).getByText('1 slide')
    const touch = (y: number) => ({ touches: [{ clientX: 20, clientY: y, identifier: 1, target }] })
    vi.useFakeTimers()
    fireEvent.touchStart(target, touch(146))
    act(() => vi.advanceTimersByTime(300))
    fireEvent.touchMove(target, touch(26))
    fireEvent.touchEnd(target, { changedTouches: [{ clientX: 20, clientY: 26, identifier: 1 }] })
    act(() => vi.advanceTimersByTime(100))
    expect(titles()).toEqual(['Vectors', 'Matrices', 'Eigen'])

    fireEvent.touchStart(target, touch(146))
    act(() => vi.advanceTimersByTime(400))
    fireEvent.touchMove(target, touch(26))
    fireEvent(
      screen.getByRole('list', { name: 'Outline' }),
      new MouseEvent('pointerup', { bubbles: true, clientX: 20, clientY: 26 }),
    )
    fireEvent.touchEnd(target, { changedTouches: [{ clientX: 20, clientY: 26, identifier: 1 }] })
    act(() => vi.advanceTimersByTime(100))
    vi.useRealTimers()
    expect(titles()).toEqual(['Eigen', 'Vectors', 'Matrices'])
  })

  it('merges a chapter with the next one into one chapter owning both slide sets', () => {
    const { onSubmit } = setup()
    fireEvent.click(within(row('Vectors')).getByRole('button', { name: 'Merge with next chapter' }))

    expect(titles()).toEqual(['Vectors', 'Eigen'])
    expect(within(row('Vectors')).getByText('6 slides')).toBeInTheDocument()
    expect(within(row('Vectors')).getByText('00:00–20:00')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))
    expect(lastSubmitted(onSubmit).chapters[0].slide_keys).toHaveLength(6)
    expect(within(row('Eigen')).getByRole('button', { name: 'Merge with next chapter' })).toBeDisabled()
  })

  it('deletes a chapter, leaves its slides out of the note and keeps the last chapter', () => {
    const { onSubmit } = setup()
    fireEvent.click(within(row('Matrices')).getByRole('button', { name: 'Delete chapter' }))
    expect(titles()).toEqual(['Vectors', 'Eigen'])
    expect(screen.getByText('2 slides left out of the note')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))
    expect(lastSubmitted(onSubmit).skipped_keys).toEqual(['aaaa0000_005', 'aaaa0000_006'])

    fireEvent.click(within(row('Vectors')).getByRole('button', { name: 'Delete chapter' }))
    expect(within(row('Eigen')).getByRole('button', { name: 'Delete chapter' })).toBeDisabled()
  })

  it('adds a chapter after another by splitting its slides, and asks for its title', () => {
    const { onSubmit } = setup()
    fireEvent.click(within(row('Vectors')).getByRole('button', { name: 'Add chapter after' }))

    expect(titles()).toEqual(['Vectors', 'New chapter', 'Matrices', 'Eigen'])
    expect(within(row('Vectors')).getByText('2 slides')).toBeInTheDocument()
    expect(within(row('New chapter')).getByText('2 slides')).toBeInTheDocument()

    fireEvent.change(within(row('New chapter')).getByLabelText('Chapter title'), { target: { value: 'Norms' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))
    expect(lastSubmitted(onSubmit).chapters.map((c) => c.title)).toEqual(['Vectors', 'Norms', 'Matrices', 'Eigen'])
  })

  it('adds a chapter after a one-slide chapter by splitting its recording range', () => {
    setup()
    fireEvent.click(within(row('Eigen')).getByRole('button', { name: 'Add chapter after' }))

    expect(titles()).toEqual(['Vectors', 'Matrices', 'Eigen', 'New chapter'])
    expect(within(row('Eigen')).getByText('20:00–22:30')).toBeInTheDocument()
    expect(within(row('New chapter')).getByText('22:30–25:00')).toBeInTheDocument()
  })

  it('blocks starting while a title is blank', () => {
    const { onSubmit } = setup()
    fireEvent.change(within(row('Eigen')).getByLabelText('Chapter title'), { target: { value: '  ' } })

    expect(screen.getByRole('button', { name: 'Start generating' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('shows the outline submission failure and sign-in step once', () => {
    setup({ error: 'Not authenticated' })
    expect(screen.getByRole('alert').textContent).toBe('Not authenticated. Sign in again.')
  })

  it('shows a shared submission and retry error only in the fallback notice', () => {
    setup({
      fallback: { reason: 'invalid_reply', split_by: 'pages' },
      error: 'Not authenticated',
      retryError: 'Not authenticated',
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Not authenticated. Sign in again.')
  })

  it('shows the server refusal and disables editing while the outline is being submitted', () => {
    setup({ error: 'Chapter 1 needs a title', submitting: true })

    expect(screen.getByRole('alert')).toHaveTextContent('Chapter 1 needs a title')
    expect(screen.getByRole('button', { name: 'Start generating' })).toBeDisabled()
    expect(within(row('Vectors')).getByLabelText('Chapter title')).toBeDisabled()
    expect(within(row('Vectors')).getByRole('button', { name: 'Move chapter down' })).toBeDisabled()
  })
})

describe('OutlineEditor fallback', () => {
  it('shows why the outline was split, retries, locks while retrying and keeps edits on failure', () => {
    const onSubmit = vi.fn()
    const onRetry = vi.fn()
    const fallback = { reason: 'invalid_reply' as const, split_by: 'pages' as const }
    const { rerender } = render(
      <OutlineEditor outline={outline()} onSubmit={onSubmit} fallback={fallback} onRetry={onRetry} />,
    )
    expect(
      screen.getByText('The model returned an invalid outline, so this outline was split by pages.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Retrying replaces the current outline and your edits.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry with the model' }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    fireEvent.change(within(row('Vectors')).getByLabelText('Chapter title'), { target: { value: 'My chapter' } })
    rerender(<OutlineEditor outline={outline()} onSubmit={onSubmit} fallback={fallback} onRetry={onRetry} retrying />)
    expect(within(row('My chapter')).getByLabelText('Chapter title')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Generating the outline with the model…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Start generating' })).toBeDisabled()

    rerender(
      <OutlineEditor
        outline={outline()}
        onSubmit={onSubmit}
        fallback={fallback}
        onRetry={onRetry}
        retryError="upstream busy"
        retryErrorCode="upstream"
      />,
    )
    expect(within(row('My chapter')).getByLabelText('Chapter title')).toHaveValue('My chapter')
    expect(screen.getByRole('alert')).toHaveTextContent('upstream busy')
    expect(screen.getByRole('alert')).toHaveTextContent('The current outline and your changes are kept.')
  })
})
