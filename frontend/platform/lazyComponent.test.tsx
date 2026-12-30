import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nextProvider } from 'react-i18next'
import { createLocaleI18n } from '@/test/localeI18n'
import { lazyComponent } from './lazyComponent'

function Pending(_props: { label: string }): JSX.Element {
  return <div>{_props.label}</div>
}

describe('lazyComponent', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders the provided fallback while the module loads', () => {
    const Component = lazyComponent(() => new Promise<{ default: typeof Pending }>(() => undefined), {
      fallback: <span>Loading action</span>,
    })
    const view = render(<Component label="Done" />)
    expect(screen.getByText('Loading action')).toBeInTheDocument()
    expect(view.container.querySelector('.h-full')).toBeNull()
    view.unmount()
  })

  it('supports a null fallback so inline slots do not reserve space', () => {
    const Component = lazyComponent(() => new Promise<{ default: typeof Pending }>(() => undefined), {
      fallback: null,
    })
    const view = render(<Component label="Done" />)
    expect(view.container.textContent).toBe('')
    view.unmount()
  })

  it('shares the loaded instance across mounts without flashing the fallback again', async () => {
    const loader = vi.fn().mockResolvedValue({ default: Pending })
    const Component = lazyComponent(loader, { fallback: <span>Loading action</span> })
    const first = render(<Component label="Loaded" />)
    expect(await screen.findByText('Loaded')).toBeInTheDocument()
    first.unmount()

    const second = render(<Component label="Remounted" />)
    expect(screen.getByText('Remounted')).toBeInTheDocument()
    expect(screen.queryByText('Loading action')).not.toBeInTheDocument()
    expect(loader).toHaveBeenCalledTimes(1)
    second.unmount()
  })

  it('shows a retryable panel error and logs when the loader rejects', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error('chunk unavailable'))
      .mockResolvedValueOnce({ default: Pending })
    const Component = lazyComponent(loader)
    const view = render(
      <I18nextProvider i18n={createLocaleI18n('en')}>
        <Component label="Recovered" />
      </I18nextProvider>,
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load this panel.')
    expect(errorLog).toHaveBeenCalledWith('Failed to load lazy slot component', expect.any(Error))

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Recovered')).toBeInTheDocument()
    expect(loader).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it('shows the panel failure and retry action in Chinese', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const Component = lazyComponent(() => Promise.reject(new Error('chunk unavailable')))
    render(
      <I18nextProvider i18n={createLocaleI18n('zh')}>
        <Component />
      </I18nextProvider>,
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('无法加载此面板。')
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })

  it('renders nothing for a failed inline action', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const Component = lazyComponent(() => Promise.reject(new Error('chunk unavailable')), { fallback: null })
    const view = render(<Component label="Unused" />)

    await waitFor(() => expect(errorLog).toHaveBeenCalledWith('Failed to load lazy slot component', expect.any(Error)))
    expect(view.container.textContent).toBe('')
    view.unmount()
  })
})
