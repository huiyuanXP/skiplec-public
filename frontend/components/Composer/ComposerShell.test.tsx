import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ComposerShell } from './ComposerShell'

describe('ComposerShell', () => {
  it('renders model, effort and sources in order before the actions', () => {
    render(
      <ComposerShell
        model={<button type="button">Model</button>}
        effort={<button type="button">Effort</button>}
        sources={<button type="button">Sources</button>}
        actions={<button type="button">Send</button>}
      >
        <textarea aria-label="Message" />
      </ComposerShell>,
    )

    const row = screen.getByRole('button', { name: 'Model' }).closest('[data-composer-row]') as HTMLElement
    const slots = Array.from(row.querySelectorAll<HTMLElement>('[data-composer-slot]')).map((slot) => slot.dataset.composerSlot)
    expect(slots).toEqual(['model', 'effort', 'sources', 'actions'])
  })

  it('leaves no gap element for an empty effort slot', () => {
    render(
      <ComposerShell model={<button type="button">Model</button>} sources={<button type="button">Sources</button>}>
        <textarea aria-label="Message" />
      </ComposerShell>,
    )

    const row = screen.getByRole('button', { name: 'Model' }).closest('[data-composer-row]') as HTMLElement
    const children = Array.from(row.children).map((child) => (child as HTMLElement).dataset.composerSlot ?? child.tagName)
    expect(children).toEqual(['model', 'sources', 'SPAN'])
    expect(row.querySelector('[data-composer-slot="effort"]')).toBeNull()
  })
})
