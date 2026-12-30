import { NoteFile, NoteFileSource, NoteFileType } from '../types'

const DEFAULT_SELECTED_SOURCES: Record<NoteFileType, NoteFileSource[]> = {
  recording: ['transcript', 'screenshot'],
  slides: ['screenshot'],
  subtitle: [],
}

const ALLOWED_SOURCES: Record<NoteFileType, NoteFileSource[]> = {
  recording: ['transcript', 'screenshot'],
  slides: ['screenshot'],
  subtitle: [],
}

export function createNoteFile(type: NoteFileType, file: File): NoteFile {
  return {
    type,
    file,
    name: file.name,
    selectedSources: [...DEFAULT_SELECTED_SOURCES[type]],
  }
}

export function normalizeNoteFile(noteFile: NoteFile): NoteFile {
  const allowedSources = new Set(ALLOWED_SOURCES[noteFile.type])
  const selectedSources = (noteFile.selectedSources ?? DEFAULT_SELECTED_SOURCES[noteFile.type]).filter((source) =>
    allowedSources.has(source),
  )

  return {
    ...noteFile,
    selectedSources,
  }
}

function hasSelectedGenerationSource(noteFile: NoteFile): boolean {
  if (noteFile.type === 'subtitle') {
    return false
  }
  return (normalizeNoteFile(noteFile).selectedSources ?? []).length > 0
}

export function recordingUsesTranscript(noteFile: NoteFile): boolean {
  return noteFile.type === 'recording' && (normalizeNoteFile(noteFile).selectedSources ?? []).includes('transcript')
}

export function getActiveGenerationFiles(files: NoteFile[]): NoteFile[] {
  return files.map(normalizeNoteFile).filter(hasSelectedGenerationSource)
}
