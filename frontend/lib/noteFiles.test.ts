import { describe, expect, it } from 'vitest'
import { createNoteFile, getActiveGenerationFiles, normalizeNoteFile, recordingUsesTranscript } from './noteFiles'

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
})
