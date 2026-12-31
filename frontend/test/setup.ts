import '@testing-library/jest-dom'
import { resetTooltipLayer } from '../lib/tooltipLayer'

const originalConsoleError = console.error.bind(console)

console.error = (...args: unknown[]) => {
  if (args.some((arg) => typeof arg === 'string' && arg.includes('not wrapped in act'))) {
    return
  }
  originalConsoleError(...args)
}

// Node's BroadcastChannel reaches the other Vitest worker threads, so files running side by side would
// receive each other's messages. Suites about cross-tab messages stub their own channel.
Reflect.deleteProperty(globalThis, 'BroadcastChannel')

// Mock matchMedia for jsdom (used by useIsMobile, theme hooks, etc.); suites that run in Node have no window.
Object.defineProperty(globalThis, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
})

// jsdom moves the document selection into whatever takes focus and clears it on blur. Browsers keep
// the selected passage when a button or field takes focus, which the selection toolbars rely on.
if (typeof HTMLElement !== 'undefined') {
  for (const name of ['focus', 'blur'] as const) {
    const original = HTMLElement.prototype[name]
    HTMLElement.prototype[name] = function (this: HTMLElement, options?: FocusOptions) {
      const selection = this.ownerDocument.getSelection()
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).cloneRange() : null
      original.call(this, options)
      if (!range || !selection?.isCollapsed) return
      selection.removeAllRanges()
      selection.addRange(range)
    }
  }
}

// The tooltip layer is one element on document.body; a test that unmounts a focused
// control leaves its text behind, so each test starts with no hint showing.
afterEach(() => {
  resetTooltipLayer()
})
