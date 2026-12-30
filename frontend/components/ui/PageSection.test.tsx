import { fireEvent, render, screen, within } from '@testing-library/react'
import { assert, describe, expect, it, vi } from 'vitest'
import { PageSection } from './PageSection'
import { SectionCollapseContext, type SectionCollapse } from './sectionCollapse'
import { SectionNotice } from './SectionNotice'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

describe('PageSection', () => {
  it('names the region by its heading and shows the note, actions and content', () => {
    render(
      <PageSection title="Toolbars" note="One sentence." actions={<button type="button">Restore</button>} aria-busy>
        <p>Body</p>
      </PageSection>,
    )

    const region = screen.getByRole('region', { name: 'Toolbars' })
    expect(region).toHaveAttribute('aria-busy', 'true')
    expect(within(region).getByRole('heading', { level: 2, name: 'Toolbars' })).toBeInTheDocument()
    expect(within(screen.getByRole('heading')).queryByRole('button')).toBeNull()
    expect(within(region).getByText('One sentence.')).toBeInTheDocument()
    expect(within(region).getByRole('button', { name: 'Restore' })).toBeInTheDocument()
    expect(within(region).getByText('Body')).toBeInTheDocument()
  })

  it('keeps a hidden title available to screen readers', () => {
    render(<PageSection title="Account" titleHidden />)

    expect(screen.getByRole('region', { name: 'Account' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Account' })).toHaveClass('sr-only')
  })

  it('lets aria-label name the region and gives each section its own heading', () => {
    render(
      <>
        <PageSection title="Models" aria-label="Endpoint models" />
        <PageSection title="Profiles" />
      </>,
    )

    expect(screen.getByRole('region', { name: 'Endpoint models' })).not.toHaveAttribute('aria-labelledby')
    expect(screen.getByRole('region', { name: 'Profiles' })).toBeInTheDocument()
    const [first, second] = screen.getAllByRole('heading')
    expect(first.id).not.toBe(second.id)
  })
})

function createCollapse(overrides: Partial<SectionCollapse> = {}): SectionCollapse {
  return {
    collapsible: true,
    collapsed: false,
    setCollapsed: vi.fn(),
    revealKey: null,
    onReveal: vi.fn(),
    ...overrides,
  }
}

function controlledBody(toggle: HTMLElement): HTMLElement {
  const id = toggle.getAttribute('aria-controls')
  assert(id)
  const body = document.getElementById(id)
  assert(body)
  return body
}

describe('collapsible PageSection', () => {
  it('keeps the title visible and lets links and actions work independently of the toggle', () => {
    const collapse = createCollapse()
    const restore = vi.fn()
    const openHelp = vi.fn()
    render(
      <SectionCollapseContext.Provider value={collapse}>
        <PageSection
          title="Toolbars"
          titleHidden
          note={<a href="#help" onClick={openHelp}>Help</a>}
          actions={<button type="button" onClick={restore}>Restore</button>}
        >
          Body
        </PageSection>
      </SectionCollapseContext.Provider>,
    )

    const region = screen.getByRole('region', { name: 'Toolbars' })
    const heading = within(region).getByRole('heading', { name: 'Toolbars' })
    expect(heading).not.toHaveClass('sr-only')
    const toggle = within(heading).getByRole('button', { name: 'Toolbars', expanded: true })
    fireEvent.click(within(region).getByRole('button', { name: 'Restore' }))
    fireEvent.click(within(region).getByRole('link', { name: 'Help' }))
    expect(restore).toHaveBeenCalledOnce()
    expect(openHelp).toHaveBeenCalledOnce()
    expect(collapse.setCollapsed).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    expect(collapse.setCollapsed).toHaveBeenCalledWith(true)
  })

  it('keeps the same input and actions mounted through collapse, expansion and changes of mode', () => {
    const collapse = createCollapse()
    const section = (collapsed: boolean, collapsible = true) => (
      <SectionCollapseContext.Provider value={{ ...collapse, collapsed, collapsible }}>
        <PageSection title="Profile" actions={<button type="button">Save</button>}>
          <input aria-label="Name" />
        </PageSection>
      </SectionCollapseContext.Provider>
    )
    const { rerender } = render(section(false))
    const input = screen.getByRole('textbox')
    const action = screen.getByRole('button', { name: 'Save' })
    const toggle = screen.getByRole('button', { name: 'Profile' })
    const body = controlledBody(toggle)
    expect(body).toContainElement(input)
    fireEvent.change(input, { target: { value: 'Ada' } })

    rerender(section(true))
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(body).toHaveAttribute('hidden', 'until-found')
    expect(body).toContainElement(input)
    expect(action).toBeInTheDocument()
    expect(action).not.toBeVisible()
    fireEvent.click(toggle)
    expect(collapse.setCollapsed).toHaveBeenCalledWith(false)

    rerender(section(false))
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(body).not.toHaveAttribute('hidden')
    expect(action).toBeVisible()
    expect(screen.getByRole('textbox')).toBe(input)
    expect(input).toHaveValue('Ada')

    rerender(section(true, false))
    expect(screen.queryByRole('button', { name: 'Profile' })).toBeNull()
    expect(screen.getByRole('textbox')).toBe(input)
    rerender(section(false))
    expect(screen.getByRole('textbox')).toBe(input)
    expect(input).toHaveValue('Ada')
  })

  it('expands when find in page matches collapsed content', () => {
    const collapse = createCollapse({ collapsed: true })
    render(
      <SectionCollapseContext.Provider value={collapse}>
        <PageSection title="Models">Model list</PageSection>
      </SectionCollapseContext.Provider>,
    )
    const toggle = screen.getByRole('button', { name: 'Models' })
    const body = controlledBody(toggle)
    fireEvent(body, new Event('beforematch'))
    expect(collapse.setCollapsed).toHaveBeenCalledWith(false)
  })

  it('describes the toggle with each active kind once, only while collapsed', () => {
    const collapse = createCollapse()
    const section = (collapsed: boolean, dirty: number, failed = true) => (
      <SectionCollapseContext.Provider value={{ ...collapse, collapsed }}>
        <PageSection title="Models">
          <div>
            {dirty > 0 && <SectionNotice kind="unsaved" />}
            {dirty > 1 && <SectionNotice kind="unsaved" />}
            {failed && <SectionNotice kind="failed" />}
          </div>
        </PageSection>
      </SectionCollapseContext.Provider>
    )
    const { rerender } = render(section(false, 2))
    const status = screen.getByRole('status', { hidden: true })
    expect(status).toBeEmptyDOMElement()
    rerender(section(true, 2))
    const toggle = screen.getByRole('button', { name: 'Models' })
    expect(toggle).toHaveAttribute('aria-describedby', status.id)
    expect(toggle).toHaveAccessibleDescription('Needs attention Unsaved changes')
    expect(screen.getByRole('region', { name: 'Models' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Models' })).toBeInTheDocument()
    rerender(section(true, 1, false))
    expect(toggle).toHaveAccessibleDescription('Unsaved changes')
    rerender(section(true, 0, false))
    expect(status).toBeEmptyDOMElement()
    rerender(section(true, 0))
    expect(toggle).toHaveAccessibleDescription('Needs attention')
    rerender(section(false, 0))
    expect(status).toBeEmptyDOMElement()
  })

  it('registers notices with the closest section and tolerates a standalone notice', () => {
    render(
      <>
        <SectionNotice kind="failed" />
        <SectionCollapseContext.Provider value={createCollapse({ collapsed: true })}>
          <PageSection title="Outer">
            <PageSection title="Inner">
              <SectionNotice kind="unsaved" />
            </PageSection>
          </PageSection>
        </SectionCollapseContext.Provider>
      </>,
    )
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    expect(screen.queryByText('Needs attention')).toBeNull()
  })

  it('reveals once per link and supplies a focusable heading when the section stands alone', () => {
    const onReveal = vi.fn()
    const section = (revealKey: string | null, collapsible = true) => (
      <SectionCollapseContext.Provider value={createCollapse({ revealKey, collapsible, onReveal })}>
        <PageSection title="Profile" />
      </SectionCollapseContext.Provider>
    )
    const { rerender } = render(section('a'))
    const region = screen.getByRole('region')
    const toggle = screen.getByRole('button')
    expect(onReveal).toHaveBeenCalledWith(region, toggle)
    rerender(section('a'))
    expect(onReveal).toHaveBeenCalledOnce()
    rerender(section('b'))
    expect(onReveal).toHaveBeenCalledTimes(2)
    rerender(section(null, false))
    expect(onReveal).toHaveBeenCalledTimes(2)
    rerender(section('b', false))
    const heading = screen.getByRole('heading')
    expect(heading).toHaveAttribute('tabindex', '-1')
    expect(onReveal).toHaveBeenCalledTimes(3)
    expect(onReveal).toHaveBeenLastCalledWith(region, heading)
  })
})
