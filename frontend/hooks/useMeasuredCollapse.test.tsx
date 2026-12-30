import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { measuredCollapseMeasureClass, useMeasuredCollapse } from './useMeasuredCollapse'

interface Widths {
  container: number
  full: number
  icons: number
  overflow?: number
}

function rect(width: number): DOMRect {
  return {
    x: 0,
    y: 0,
    width,
    height: 32,
    top: 0,
    left: 0,
    right: width,
    bottom: 32,
    toJSON: () => ({}),
  } as DOMRect
}

function Probe(): JSX.Element {
  const { containerRef, fullMeasureRef, iconsMeasureRef, overflowMeasureRef, mode, overflowFits } =
    useMeasuredCollapse()
  return (
    <div ref={containerRef} data-testid="measured-header">
      <output data-testid="mode">{mode}</output>
      <output data-testid="overflow-fits">{String(overflowFits)}</output>
      <div ref={overflowMeasureRef} data-measure="overflow" className={measuredCollapseMeasureClass}>
        More
      </div>
      <div ref={fullMeasureRef} data-measure="full" className={measuredCollapseMeasureClass}>
        Full label
      </div>
      <div ref={iconsMeasureRef} data-measure="icons" className={measuredCollapseMeasureClass}>
        Icon
      </div>
    </div>
  )
}

function installWidths(widths: Widths) {
  const original = HTMLElement.prototype.getBoundingClientRect
  const originalObserver = globalThis.ResizeObserver
  const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = []
  class MockResizeObserver implements ResizeObserver {
    private readonly targets = new Set<Element>()
    private readonly callback: ResizeObserverCallback

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
      observers.push({ callback, targets: this.targets })
    }

    observe(target: Element): void {
      this.targets.add(target)
    }

    unobserve(target: Element): void {
      this.targets.delete(target)
    }

    disconnect(): void {
      this.targets.clear()
    }
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, writable: true, value: MockResizeObserver })
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    const measure = this.dataset.measure
    if (measure === 'full') return rect(widths.full)
    if (measure === 'icons') return rect(widths.icons)
    if (measure === 'overflow') return rect(widths.overflow ?? 0)
    if (this.dataset.testid === 'measured-header') return rect(widths.container)
    return original.call(this)
  }
  const notify = (target: Element | null) => {
    act(() => {
      for (const observer of observers) {
        const observed = [...observer.targets].filter((item) => !target || item === target)
        if (!observed.length) continue
        const entries = observed.map(
          (item) =>
            ({
              target: item,
              contentRect: rect(
                item instanceof HTMLElement && item.dataset.measure === 'full'
                  ? widths.full
                  : item instanceof HTMLElement && item.dataset.measure === 'icons'
                    ? widths.icons
                    : widths.container,
              ),
            }) as ResizeObserverEntry,
        )
        observer.callback(entries, {} as ResizeObserver)
      }
    })
  }
  return {
    setContainerWidth(width: number) {
      widths.container = width
      notify(screen.getByTestId('measured-header'))
    },
    setTrialWidth(kind: 'full' | 'icons', width: number) {
      widths[kind] = width
      notify(document.querySelector(`[data-measure="${kind}"]`))
    },
    observedCount() {
      return observers.reduce((sum, observer) => sum + observer.targets.size, 0)
    },
    restore() {
      HTMLElement.prototype.getBoundingClientRect = original
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: originalObserver,
      })
    },
  }
}

describe('useMeasuredCollapse', () => {
  let restore: (() => void) | null = null

  afterEach(() => {
    restore?.()
    restore = null
  })

  it('collapses from full labels to icons and then to the overflow menu as the header narrows', () => {
    const widths = { container: 320, full: 300, icons: 160 }
    const control = installWidths(widths)
    restore = control.restore
    render(<Probe />)
    expect(control.observedCount()).toBe(4)
    expect(screen.getByTestId('mode')).toHaveTextContent('full')

    control.setContainerWidth(200)
    expect(screen.getByTestId('mode')).toHaveTextContent('icons')

    control.setContainerWidth(120)
    expect(screen.getByTestId('mode')).toHaveTextContent('overflow')

    control.setContainerWidth(320)
    expect(screen.getByTestId('mode')).toHaveTextContent('full')
  })

  it('reports a header that is narrower than its overflow controls', () => {
    const control = installWidths({ container: 320, full: 500, icons: 420, overflow: 300 })
    restore = control.restore
    render(<Probe />)
    expect(screen.getByTestId('overflow-fits')).toHaveTextContent('true')

    control.setContainerWidth(280)
    expect(screen.getByTestId('mode')).toHaveTextContent('overflow')
    expect(screen.getByTestId('overflow-fits')).toHaveTextContent('false')

    control.setContainerWidth(360)
    expect(screen.getByTestId('overflow-fits')).toHaveTextContent('true')
  })

  it('keeps full labels when no width has been measured yet', () => {
    const control = installWidths({ container: 0, full: 300, icons: 160 })
    restore = control.restore
    render(<Probe />)
    expect(screen.getByTestId('mode')).toHaveTextContent('full')
  })

  it('remeasures when a trial row changes width without a container resize', () => {
    const control = installWidths({ container: 320, full: 200, icons: 120 })
    restore = control.restore
    render(<Probe />)
    expect(screen.getByTestId('mode')).toHaveTextContent('full')

    control.setTrialWidth('full', 500)
    expect(screen.getByTestId('mode')).toHaveTextContent('icons')

    control.setTrialWidth('full', 200)
    expect(screen.getByTestId('mode')).toHaveTextContent('full')
  })
})
