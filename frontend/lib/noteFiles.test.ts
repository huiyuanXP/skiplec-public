import { describe, expect, it } from 'vitest'
import {
  addSlides,
  createNoteFile,
  DUPLICATE_SLIDES,
  getActiveGenerationFiles,
  normalizeNoteFile,
  recordingUsesTranscript,
  SLIDES_NEED_PDF,
  slidesNeedPdf,
} from './noteFiles'

function slide(name: string, content = 'pdf'): ReturnType<typeof createNoteFile> {
  return createNoteFile('slides', new File([content], name, { type: 'application/pdf' }))
}

describe('noteFiles', () => {
  it('assigns default sources by file type', () => {
    const recording = createNoteFile('recording', new File(['video'], 'lecture.mp4', { type: 'video/mp4' }))
    const slides = createNoteFile('slides', new File(['pdf'], 'deck.pdf', { type: 'application/pdf' }))
    const subtitle = createNoteFile('subtitle', new File(['subs'], 'lecture.srt', { type: 'text/plain' }))

    expect(recording.selectedSources).toEqual(['transcript', 'screenshot'])
    expect(slides.selectedSources).toEqual(['screenshot'])
    expect(subtitle.selectedSources).toEqual([])
  })

  it('filters active generation files based on selected sources', () => {
    const activeRecording = normalizeNoteFile({
      ...createNoteFile('recording', new File(['video'], 'lecture.mp4', { type: 'video/mp4' })),
      selectedSources: ['transcript'],
    })
    const inactiveSlides = normalizeNoteFile({
      ...createNoteFile('slides', new File(['pdf'], 'deck.pdf', { type: 'application/pdf' })),
      selectedSources: [],
    })

    expect(getActiveGenerationFiles([activeRecording, inactiveSlides])).toEqual([activeRecording])
    expect(recordingUsesTranscript(activeRecording)).toBe(true)
  })

  it('keeps the first slide when a later slide has the same name', () => {
    const first = slide('slides.pdf', 'first')
    const second = slide('slides.pdf', 'second')

    const result = addSlides([first], [second])

    expect(result.files).toEqual([first])
    expect(result.problems).toEqual([{ key: DUPLICATE_SLIDES, values: { name: 'slides.pdf' } }])
  })

  it('compares slide names after storage sanitizing and case folding', () => {
    const first = slide('a/b.pdf', 'first')
    const second = slide('A_B.PDF', 'second')
    const third = slide('..deck.pptx', 'third')

    const result = addSlides([first], [second])

    expect(result.files).toEqual([first])
    expect(result.problems).toEqual([{ key: DUPLICATE_SLIDES, values: { name: 'A_B.PDF' } }])
    expect(slidesNeedPdf(third.name)).toBe(true)
    expect(slidesNeedPdf('deck.Keys')).toBe(false)
  })

  it('rejects a PowerPoint or Keynote file with an export hint', () => {
    const pptx = slide('deck.pptx', 'pptx')

    const result = addSlides([], [pptx])

    expect(result.files).toEqual([])
    expect(result.problems).toEqual([{ key: SLIDES_NEED_PDF }])
  })

  it('gives the export hint once per selection and names each duplicate once', () => {
    expect(addSlides([], [slide('one.pptx'), slide('two.pptx')]).problems).toEqual([{ key: SLIDES_NEED_PDF }])
    const first = slide('slides.pdf', 'first')
    const second = slide('slides.pdf', 'second')
    expect(addSlides([], [first, second, slide('slides.pdf', 'third')]).problems).toEqual([
      { key: DUPLICATE_SLIDES, values: { name: 'slides.pdf' } },
    ])
  })

  it('passes files of other types through', () => {
    const recording = createNoteFile('recording', new File(['video'], 'lecture.mp4', { type: 'video/mp4' }))

    expect(addSlides([], [recording])).toEqual({ files: [recording], problems: [] })
  })
})
