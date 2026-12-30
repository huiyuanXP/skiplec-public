import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { FileText, MessageCircle, NotebookText } from 'lucide-react'
import { MobilePanelDrawer } from './MobilePanelDrawer'
import type { PanelDefinition } from './panelTypes'
import type { PanelId } from './workbenchLayout'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const panels: PanelDefinition[] = [
  { id: 'notes', label: 'Notes', placement: 'left', icon: NotebookText, render: () => <div>notes content</div> },
  {
    id: 'pdf',
    label: 'PDF',
    icon: FileText,
    render: () => <div>pdf content</div>,
    disabled: true,
    disabledReason: 'Upload a file to see pages',
  },
  { id: 'chat', label: 'Chat', icon: MessageCircle, render: () => <div>chat content</div>, keepAlive: true },
]

function Harness({ initial, drawerPanels = panels }: { initial: PanelId | null; drawerPanels?: PanelDefinition[] }) {
  const [active, setActive] = useState<PanelId | null>(initial)
  return (
    <>
      <button type="button" onClick={() => setActive('notes')}>
        Show notes panel
      </button>
      <MobilePanelDrawer
        panels={drawerPanels}
        activePanel={active}
        onSelect={setActive}
        onClose={() => setActive(null)}
      />
    </>
  )
}

function AvailabilityHarness() {
  const [available, setAvailable] = useState(false)
  const current = panels.map((panel) =>
    panel.id === 'pdf' ? { ...panel, disabled: !available } : panel,
  )
  return (
    <>
      <button type="button" onClick={() => setAvailable(true)}>
        Upload file
      </button>
      <MobilePanelDrawer panels={current} activePanel="notes" onSelect={() => undefined} onClose={() => undefined} />
    </>
  )
}

describe('MobilePanelDrawer', () => {
  it('shows one panel at a time and switches with the icon strip', async () => {
    const user = userEvent.setup()
    render(<Harness initial="notes" />)
    expect(screen.getByRole('dialog', { name: 'Notes' })).toHaveClass('left-0', 'w-[90vw]', 'max-w-[420px]')
    expect(screen.getByText('notes content')).toBeInTheDocument()
    expect(screen.queryByText('chat content')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Chat' }))
    expect(screen.getByRole('dialog', { name: 'Chat' })).toHaveClass('right-0', 'w-full')
    expect(screen.getByText('chat content')).toBeInTheDocument()
    expect(screen.queryByText('notes content')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('leaves the drawer open when Escape belongs to its diagram or branch dialog', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <>
        <Harness initial="notes" />
        <dialog open>Branch</dialog>
      </>,
    )
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'Notes' })).toBeVisible()
    rerender(
      <>
        <Harness initial="notes" />
      </>,
    )
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Notes' })).not.toBeInTheDocument()
  })

  it('does not open a disabled panel', async () => {
    const user = userEvent.setup()
    render(<Harness initial="notes" />)
    await user.click(screen.getByRole('button', { name: 'PDF' }))
    expect(screen.queryByText('pdf content')).not.toBeInTheDocument()
    expect(screen.getByText('notes content')).toBeInTheDocument()
  })

  it('tells a touch user why a disabled panel stays closed', async () => {
    const user = userEvent.setup()
    render(<Harness initial="notes" />)
    expect(screen.getByRole('status').textContent).toBe('')
    await user.click(screen.getByRole('button', { name: 'PDF' }))
    expect(screen.getByRole('status')).toHaveTextContent('Upload a file to see pages')
    await user.click(screen.getByRole('button', { name: 'Chat' }))
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('drops the disabled reason when the drawer closes and opens again', async () => {
    const user = userEvent.setup()
    render(<Harness initial="notes" />)
    await user.click(screen.getByRole('button', { name: 'PDF' }))
    expect(screen.getByRole('status')).toHaveTextContent('Upload a file to see pages')
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await user.click(screen.getByRole('button', { name: 'Show notes panel' }))
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('drops the disabled reason once the panel becomes available', async () => {
    const user = userEvent.setup()
    render(<AvailabilityHarness />)
    await user.click(screen.getByRole('button', { name: 'PDF' }))
    expect(screen.getByRole('status')).toHaveTextContent('Upload a file to see pages')
    await user.click(screen.getByRole('button', { name: 'Upload file' }))
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('closes from the close button', async () => {
    const user = userEvent.setup()
    render(<Harness initial="chat" />)
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByText('notes content')).not.toBeInTheDocument()
  })

  it('keeps a keep-alive panel mounted after it was shown', async () => {
    const user = userEvent.setup()
    render(<Harness initial="chat" />)
    await user.click(screen.getByRole('button', { name: 'Notes' }))
    expect(screen.getByText('chat content')).not.toBeVisible()
  })
})
