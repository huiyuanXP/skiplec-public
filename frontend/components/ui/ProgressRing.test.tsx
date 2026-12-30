import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ProgressRing } from './ProgressRing'

describe('ProgressRing', () => {
  it('reports the completion as a percentage to assistive tech and in the middle', () => {
    render(<ProgressRing value={0.456} label="Calculus I progress" />)

    const ring = screen.getByRole('progressbar', { name: 'Calculus I progress' })
    expect(ring).toHaveAttribute('aria-valuenow', '46')
    expect(ring).toHaveTextContent(/^46$/)
  })

  it('includes the percent sign on large rings unless the value is hidden', () => {
    const { rerender } = render(<ProgressRing value={1} label="p" size={56} />)
    expect(screen.getByRole('progressbar')).toHaveTextContent('100%')
    rerender(<ProgressRing value={1} label="p" size={72} showValue={false} />)
    expect(screen.getByRole('progressbar')).toHaveTextContent(/^$/)
  })

  it('scales the track and arc together below 24px', () => {
    const { container } = render(<ProgressRing value={0.5} label="p" size={16} />)
    for (const circle of container.querySelectorAll('circle')) {
      expect(circle).toHaveAttribute('stroke-width', '2')
      expect(circle).toHaveAttribute('r', '7')
    }
  })

  it('leaves the arc empty at zero and closed at one', () => {
    const { container, rerender } = render(<ProgressRing value={0} label="p" size={40} />)
    const arc = () => container.querySelectorAll('circle')[1]
    const circumference = 2 * Math.PI * ((40 - 3) / 2)
    expect(Number(arc().getAttribute('stroke-dashoffset'))).toBeCloseTo(circumference)

    rerender(<ProgressRing value={1} label="p" size={40} />)
    expect(Number(arc().getAttribute('stroke-dashoffset'))).toBeCloseTo(0)
  })

  it('keeps out-of-range and non-numeric values inside the ring', () => {
    const { rerender } = render(<ProgressRing value={3} label="p" />)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')

    rerender(<ProgressRing value={Number.NaN} label="p" />)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0')
  })

  it('marks a ring whose completion has no answered question behind it', () => {
    render(<ProgressRing value={0.4} label="p" toVerify />)

    expect(screen.getByRole('progressbar')).toHaveAttribute('data-to-verify', 'true')
  })

  it('drops the number when the ring is too small to hold it', () => {
    render(<ProgressRing value={0.5} label="p" size={24} />)

    expect(screen.getByRole('progressbar')).not.toHaveTextContent('50')
  })
})
