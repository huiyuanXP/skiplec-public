import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { panelBand } from '@/components/ui/controls'
import { VibeStudyPanel } from './VibeStudyPanel'
import { createVibeRuntime, VibeRuntimeContext } from './vibeRuntime'
import { createVibeTestServer, type VibeTestServer } from './vibeTestServer'

const collapseState = vi.hoisted(() => ({
  mode: 'full' as 'full' | 'icons' | 'overflow',
}))

vi.mock('@/hooks/useMeasuredCollapse', () => ({
  measuredCollapseMeasureClass: 'pointer-events-none invisible absolute h-0',
  useMeasuredCollapse: () => ({
    containerRef: { current: null },
    fullMeasureRef: { current: null },
    iconsMeasureRef: { current: null },
    mode: collapseState.mode,
  }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock('./ExplainView', () => ({ ExplainView: () => null }))
vi.mock('./DeepDiveView', () => ({ DeepDiveView: () => null }))

const scope = { task_id: 'task-1', kind: 'html_note' } as never

function renderPanel() {
  return render(
    <VibeRuntimeContext.Provider value={createVibeRuntime()}>
      <VibeStudyPanel
        scope={scope}
        noteTitle="Memory"
        selection={{ model: 'model-1', provider: 'p1', thinking: '', select: vi.fn() }}
        unavailableReason={null}
        deepLearn={null}
      />
    </VibeRuntimeContext.Provider>,
  )
}

let server: VibeTestServer

describe('VibeStudyPanel header', () => {
  beforeEach(() => {
    collapseState.mode = 'full'
    server = createVibeTestServer()
    vi.stubGlobal('fetch', server.fetch)
  })

  afterEach(() => {
    server.reset()
    vi.unstubAllGlobals()
  })

  it('uses the shared panel band as the drag handle and keeps the model out of the title row', () => {
    renderPanel()

    const header = screen.getByTestId('vibe-study-header')
    expect(header).toHaveAttribute('data-panel-handle', '')
    for (const className of panelBand
      .split(' ')
      .filter((name) => !name.startsWith('px-') && !name.startsWith('gap-'))) {
      expect(header).toHaveClass(className)
    }
    expect(screen.getByRole('tab', { name: 'Explain' })).toHaveTextContent('Explain')
    expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveTextContent('Deep dive')
    expect(screen.getByRole('tablist').querySelector('svg')).toBeNull()
    expect(screen.getByRole('tablist').className).not.toContain('bg-foreground')
    expect(screen.getByRole('tab', { name: 'Explain' }).className).toContain('px-2')
    expect(screen.queryByText('Memory')).toBeNull()
    expect(header.querySelector('[data-variant="composer"]')).toBeNull()
    expect(screen.queryByRole('button', { name: /model/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument()
  })

  it('keeps the tabs as icons with tooltips at medium widths', () => {
    collapseState.mode = 'icons'
    renderPanel()

    const explain = screen.getByRole('tab', { name: 'Explain' })
    expect(explain).toHaveTextContent('')
    expect(explain).toHaveAttribute('data-tooltip')
    expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveTextContent('')
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument()
  })

  it('folds the tabs into the overflow menu when even icon controls do not fit', async () => {
    collapseState.mode = 'overflow'
    const user = userEvent.setup()
    renderPanel()

    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menuitemradio', { name: 'Explain' })).toHaveAttribute('aria-checked', 'true')
    await user.click(screen.getByRole('menuitemradio', { name: 'Deep dive' }))

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menuitemradio', { name: 'Deep dive' })).toHaveAttribute('aria-checked', 'true')
  })
})
