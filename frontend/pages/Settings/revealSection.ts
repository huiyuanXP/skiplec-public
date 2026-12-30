export function revealSection(section: HTMLElement, control: HTMLElement): (() => void) | undefined {
  const align = () => section.scrollIntoView?.({ block: 'start', behavior: 'instant' })
  control.focus({ preventScroll: true })
  align()

  // Lazy sections above the target can still change its position.
  const content = section.closest('[data-settings-content]')
  if (!content || typeof ResizeObserver === 'undefined') return

  const events = new AbortController()
  const observer = new ResizeObserver(() => {
    if (!section.isConnected) stop()
    else if (!events.signal.aborted) align()
  })
  const timer = window.setTimeout(stop, 5000)
  function stop() {
    observer.disconnect()
    events.abort()
    window.clearTimeout(timer)
  }
  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    window.addEventListener(event, stop, { capture: true, passive: true, signal: events.signal })
  }
  observer.observe(content)
  return stop
}
