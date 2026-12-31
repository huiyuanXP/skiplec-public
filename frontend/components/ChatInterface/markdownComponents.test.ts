import { describe, expect, it } from 'vitest'
import { replaceSourceMarkers } from './markdownComponents'

const plain = {
  slide: (hash: string, page: number) => `[p.${page}:${hash}]`,
  frame: (time: string) => `[${time}]`,
}

describe('replaceSourceMarkers', () => {
  it('keeps a bold run that starts right after a slide marker', () => {
    expect(replaceSourceMarkers('*slides-[be1eb014_004]**加粗**', plain)).toBe('[p.4:be1eb014]**加粗**')
    expect(replaceSourceMarkers('*slides-[be1eb014_004]***加粗**', plain)).toBe('[p.4:be1eb014]**加粗**')
  })

  it('keeps a bold run that starts right after a frame marker', () => {
    expect(replaceSourceMarkers('*frames-[12:30]**加粗**', plain)).toBe('[12:30]**加粗**')
  })

  it('drops a single closing star after a marker', () => {
    expect(replaceSourceMarkers('结论 *slides-[be1eb014_004]*。后文', plain)).toBe('结论 [p.4:be1eb014]。后文')
  })
})
