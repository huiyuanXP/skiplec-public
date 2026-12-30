import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ReadingProgressBar } from './ReadingProgressViews'
import { createReadingProgressStore } from './readingProgressStore'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      Object.entries(values ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))

const measurement = (position: number, reads: number[]) => ({
  position,
  furthest: position,
  titles: reads.map((_, index) => `Chapter ${index + 1}`),
  chapters: reads.map((read, index) => ({ index, read })),
})

describe('ReadingProgressBar', () => {
  it('starts empty and follows the scroll position of the open note', () => {
    const store = createReadingProgressStore()
    store.reset('t1')
    render(<ReadingProgressBar store={store} taskId="t1" />)
    expect(screen.getByRole('progressbar', { name: 'Reading progress' })).toHaveAttribute('aria-valuenow', '0')

    act(() => store.measure('t1', measurement(0.42, [1, 0.2])))

    const bar = screen.getByRole('progressbar', { name: 'Reading progress' })
    expect(bar).toHaveAttribute('aria-valuenow', '42')
    expect(bar.querySelector('[data-reading-bar-fill]')).toHaveStyle({ width: '42%' })
    expect(bar.querySelector('[data-reading-bar-label]')).toHaveTextContent('42%')
  })

  it('shows nothing for a note the store is not tracking yet', () => {
    const store = createReadingProgressStore()
    store.reset('other')
    store.measure('other', measurement(0.9, [1]))

    render(<ReadingProgressBar store={store} taskId="t1" />)

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0')
  })
})
