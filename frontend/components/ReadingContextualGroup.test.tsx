import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReadingContextualGroup } from './ReadingContextualGroup'
import type { ReadingActionCommands, ReadingActionId } from '../lib/actions/types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

function capabilities(ids: string[]): ReadonlySet<ReadingActionId> {
  return new Set<ReadingActionId>(ids as ReadingActionId[])
}

function rect(width: number): DOMRect {
  return {
    x: 0,
    y: 0,
    width,
    height: 28,
    top: 0,
    left: 0,
    right: width,
    bottom: 28,
    toJSON: () => ({}),
  } as DOMRect
}

describe('ReadingContextualGroup', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders figure actions from the registry, keeps labels wide and runs commands', async () => {
    const user = userEvent.setup()
    const commands: ReadingActionCommands = {
      zoomIn: vi.fn(),
      addToBoard: vi.fn(),
      explainImage: vi.fn(),
      copyImage: vi.fn(),
    }
    render(
      <ReadingContextualGroup
        kind="figure"
        capabilities={capabilities(['zoom-in', 'add-to-board', 'explain-image', 'copy-image'])}
        commands={commands}
        targetBlockId="p1-fig"
      />,
    )
    const group = screen.getByRole('toolbar', { name: 'Figure tools' })
    expect(group).toHaveAttribute('data-contextual-kind', 'figure')
    expect(within(group).getByText('Figure')).toBeInTheDocument()
    for (const name of ['Zoom in', 'Add to board', 'Explain this image', 'Copy image']) {
      expect(within(group).getByRole('button', { name })).toHaveTextContent(name)
    }
    await user.click(within(group).getByRole('button', { name: 'Add to board' }))
    expect(commands.addToBoard).toHaveBeenCalled()
    await user.click(within(group).getByRole('button', { name: 'Zoom in' }))
    expect(commands.zoomIn).toHaveBeenCalled()
  })

  it('switches to icon-only tooltips when the available width cannot hold labels', () => {
    const original = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.measure === 'contextual-full') return rect(320)
      if (this.dataset.measure === 'contextual-icons') return rect(120)
      if (this.dataset.testid === 'paper-contextual-root') return rect(180)
      return original.call(this)
    })
    render(
      <ReadingContextualGroup
        kind="figure"
        capabilities={capabilities(['add-to-board', 'copy-image'])}
        commands={{ addToBoard: vi.fn(), copyImage: vi.fn() }}
      />,
    )
    const group = screen.getByRole('toolbar', { name: 'Figure tools' })
    const addToBoard = within(group).getByRole('button', { name: 'Add to board' })
    expect(addToBoard).not.toHaveTextContent('Add to board')
    expect(addToBoard).toHaveAttribute('data-tooltip', '')
    expect(within(group).getByRole('button', { name: 'Copy image' })).not.toHaveTextContent('Copy image')
  })

  it('switches to table actions and filters disabled or hidden ones', async () => {
    const user = userEvent.setup()
    const commands: ReadingActionCommands = {
      translateTable: vi.fn(),
      exportCsv: vi.fn(),
      explain: vi.fn(),
    }
    render(
      <ReadingContextualGroup
        kind="table"
        capabilities={capabilities(['translate-table', 'export-csv', 'explain'])}
        commands={commands}
        preferences={{ hidden: ['export-csv'] }}
        targetBlockId="p1-table"
      />,
    )
    const group = screen.getByRole('toolbar', { name: 'Table tools' })
    expect(within(group).getByText('Table')).toBeInTheDocument()
    expect(within(group).queryByRole('button', { name: 'Export CSV' })).not.toBeInTheDocument()
    await user.click(within(group).getByRole('button', { name: 'Translate table' }))
    expect(commands.translateTable).toHaveBeenCalled()
    await user.click(within(group).getByRole('button', { name: 'Explain' }))
    expect(commands.explain).toHaveBeenCalled()
  })

  it('uses one roving tab stop and arrow keys inside the toolbar', async () => {
    const user = userEvent.setup()
    render(
      <ReadingContextualGroup
        kind="figure"
        capabilities={capabilities(['add-to-board', 'copy-image'])}
        commands={{ addToBoard: vi.fn(), copyImage: vi.fn() }}
      />,
    )
    const group = screen.getByRole('toolbar', { name: 'Figure tools' })
    const first = within(group).getByRole('button', { name: 'Add to board' })
    const second = within(group).getByRole('button', { name: 'Copy image' })
    expect(within(group).getAllByRole('button').filter((button) => button.getAttribute('tabindex') === '0')).toHaveLength(1)
    expect(first).toHaveAttribute('tabindex', '0')
    expect(second).toHaveAttribute('tabindex', '-1')
    first.focus()
    await user.keyboard('{ArrowRight}')
    expect(second).toHaveFocus()
    expect(second).toHaveAttribute('tabindex', '0')
  })
})
