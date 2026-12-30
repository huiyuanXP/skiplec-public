import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { panelBand } from '@/components/ui/controls'
import { PanelHeader } from './PanelHeader'

it('renders the shared panel band as the panel drag handle', () => {
  render(<PanelHeader className="justify-between">Chat</PanelHeader>)

  const header = screen.getByText('Chat')
  expect(header).toHaveAttribute('data-panel-handle', '')
  expect(header).toHaveClass(...panelBand.split(' '))
  expect(header).toHaveClass('justify-between')
})
