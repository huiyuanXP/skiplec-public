import { describe, expect, it, vi } from 'vitest'
import { refuseStrayFileDrop } from './fileDrop'

const dragEvent = (types: string[], prevented = false) => ({
  dataTransfer: { types, dropEffect: 'copy' },
  isDefaultPrevented: () => prevented,
  preventDefault: vi.fn(),
})

describe('refuseStrayFileDrop', () => {
  it('refuses a file dropped outside every drop zone so the browser keeps the page', () => {
    const event = dragEvent(['Files'])
    refuseStrayFileDrop(event)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(event.dataTransfer.dropEffect).toBe('none')
  })

  it('leaves drags that a drop zone accepted and in-page drags alone', () => {
    for (const event of [dragEvent(['Files'], true), dragEvent(['text/plain'])]) {
      refuseStrayFileDrop(event)
      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(event.dataTransfer.dropEffect).toBe('copy')
    }
  })
})
