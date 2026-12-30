/**
 * jsdom ships no PointerEvent, so a fired pointer event would lose `button` and its coordinates.
 * Import this module for its side effect in tests that drive pointer gestures.
 */
class PointerEventPolyfill extends MouseEvent {
  readonly pointerType: string
  readonly pointerId: number
  readonly isPrimary: boolean

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerType = init.pointerType ?? 'mouse'
    this.pointerId = init.pointerId ?? 1
    this.isPrimary = init.isPrimary ?? true
  }
}

if (typeof window.PointerEvent === 'undefined') {
  Object.defineProperty(window, 'PointerEvent', { value: PointerEventPolyfill, configurable: true })
}
