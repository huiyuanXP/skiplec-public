import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef } from 'react'
import { QuestionTickRail, type QuestionTick } from './QuestionTickRail'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const questions: QuestionTick[] = [
  { id: 'q1', text: 'What is a Fourier transform?' },
  { id: 'q2', text: 'Why does the series converge?' },
  { id: 'q3', text: 'Give me a worked example' },
]

/** Tops (px from the scroll container's top) of each question element, set per test. */
const tops: Record<string, number> = { q1: -300, q2: 10, q3: 400 }
const scrolledTo: string[] = []

function Host({ items = questions }: { items?: QuestionTick[] }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  return (
    <div data-testid="scope" tabIndex={0}>
      <div ref={scrollRef} data-testid="scroll">
        {items.map((question) => (
          <div key={question.id} data-question-id={question.id}>
            {question.text}
          </div>
        ))}
      </div>
      <textarea data-testid="draft" />
      <input data-testid="field" />
      <div data-testid="rich" contentEditable suppressContentEditableWarning />
      <QuestionTickRail questions={items} scrollRef={scrollRef} />
    </div>
  )
}

describe('QuestionTickRail', () => {
  beforeEach(() => {
    scrolledTo.length = 0
    Object.assign(tops, { q1: -300, q2: 10, q3: 400 })
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolledTo.push(this.getAttribute('data-question-id') ?? '')
    })
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const id = this.getAttribute('data-question-id')
      const top = id ? (tops[id] ?? 0) : 0
      return {
        top,
        bottom: top + 20,
        left: 0,
        right: 0,
        width: 0,
        height: 20,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('draws one tick per question and marks the one being read', () => {
    render(<Host />)
    const ticks = screen.getAllByTestId('question-tick')
    expect(ticks).toHaveLength(3)
    expect(ticks.map((tick) => tick.getAttribute('data-active'))).toEqual(['false', 'true', 'false'])
  })

  it('draws nothing for fewer than two questions', () => {
    render(<Host items={questions.slice(0, 1)} />)
    expect(screen.queryByTestId('question-tick')).not.toBeInTheDocument()
  })

  it('previews the questions while hovered and hides them again', async () => {
    const user = userEvent.setup()
    render(<Host />)
    const rail = screen.getByRole('navigation', { name: 'Question history' })
    expect(screen.queryByRole('button', { name: /Why does the series converge/ })).not.toBeInTheDocument()
    await user.hover(rail)
    expect(screen.getByRole('button', { name: /Why does the series converge/ })).toBeInTheDocument()
    await user.unhover(rail)
    expect(screen.queryByRole('button', { name: /Why does the series converge/ })).not.toBeInTheDocument()
  })

  it('opens the preview on a tap of the ticks', async () => {
    const user = userEvent.setup()
    render(<Host />)
    await user.click(screen.getByRole('button', { name: 'Show question history' }))
    expect(screen.getByRole('button', { name: /Why does the series converge/ })).toBeInTheDocument()
  })

  it('jumps to a question on click', async () => {
    const user = userEvent.setup()
    render(<Host />)
    await user.hover(screen.getByRole('navigation', { name: 'Question history' }))
    await user.click(screen.getByRole('button', { name: /Give me a worked example/ }))
    expect(scrolledTo).toEqual(['q3'])
    expect(screen.getAllByTestId('question-tick').map((tick) => tick.getAttribute('data-active'))).toEqual([
      'false',
      'false',
      'true',
    ])
  })

  it('moves to the previous and next question with Alt+Arrow Up and Down', () => {
    render(<Host />)
    const scope = screen.getByTestId('scope')
    fireEvent.keyDown(scope, { key: 'ArrowUp', altKey: true })
    expect(scrolledTo).toEqual(['q1'])
    fireEvent.keyDown(scope, { key: 'ArrowDown', altKey: true })
    fireEvent.keyDown(scope, { key: 'ArrowDown', altKey: true })
    expect(scrolledTo).toEqual(['q1', 'q2', 'q3'])
  })

  it('stays on the first and last question at the ends', () => {
    render(<Host />)
    const scope = screen.getByTestId('scope')
    fireEvent.keyDown(scope, { key: 'ArrowUp', altKey: true })
    fireEvent.keyDown(scope, { key: 'ArrowUp', altKey: true })
    expect(scrolledTo).toEqual(['q1'])
    fireEvent.keyDown(scope, { key: 'ArrowDown', altKey: true })
    fireEvent.keyDown(scope, { key: 'ArrowDown', altKey: true })
    fireEvent.keyDown(scope, { key: 'ArrowDown', altKey: true })
    expect(scrolledTo).toEqual(['q1', 'q2', 'q3'])
  })

  it('leaves Alt+Arrow to the text field while the user is typing', () => {
    render(<Host />)
    for (const id of ['draft', 'field', 'rich']) {
      const target = screen.getByTestId(id)
      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true })
      target.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(scrolledTo).toEqual([])
  })

  it('ignores arrows without Alt', () => {
    render(<Host />)
    fireEvent.keyDown(screen.getByTestId('scope'), { key: 'ArrowUp' })
    expect(scrolledTo).toEqual([])
  })

  it('follows the reader when the list scrolls', async () => {
    render(<Host />)
    Object.assign(tops, { q1: -900, q2: -500, q3: 5 })
    act(() => {
      fireEvent.scroll(screen.getByTestId('scroll'))
    })
    await waitFor(() =>
      expect(screen.getAllByTestId('question-tick').map((tick) => tick.getAttribute('data-active'))).toEqual([
        'false',
        'false',
        'true',
      ]),
    )
  })
})
