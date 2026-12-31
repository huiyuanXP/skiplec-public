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

export function recordingUsesScreenshots(noteFile: NoteFile): boolean {
  return noteFile.type === 'recording' && (normalizeNoteFile(noteFile).selectedSources ?? []).includes('screenshot')
}

export function getActiveGenerationFiles(files: NoteFile[]): NoteFile[] {
  return files.map(normalizeNoteFile).filter(hasSelectedGenerationSource)
}

export const SLIDES_ACCEPT = '.pdf,.ppt,.pptx,.key'
export const SLIDES_NEED_PDF = 'PowerPoint and Keynote files need to be exported to PDF first. Choose the exported PDF.'
export const DUPLICATE_SLIDES =
  'Two slide files are both named “{{name}}”. The first one is kept. Rename the other file, then add it again.'

export interface NoteFileProblem {
  key: string
  values?: { name: string }
}

export function slidesNeedPdf(fileName: string): boolean {
  return /\.(?:ppt|pptx|key)$/i.test(fileName)
}

function slideStorageName(fileName: string): string {
  return fileName.replaceAll('/', '_').replaceAll('\\', '_').replaceAll('..', '_').toLowerCase()
}

/**
 * Admits slide files into a selection; what is left out comes back as a problem.
 * Slide names compare by their stored name, the way the backend saves them.
 */
export function addSlides(current: NoteFile[], incoming: NoteFile[]): {
  files: NoteFile[]
  problems: NoteFileProblem[]
} {
  const files = [...current]
  const seenNames = new Set(
    current.filter((file) => file.type === 'slides').map((file) => slideStorageName(file.name)),
  )
  const problems: NoteFileProblem[] = []
  const reported = new Set<string>()

  function report(key: string, name?: string): void {
    const id = `${key}\u0000${name ?? ''}`
    if (reported.has(id)) return
    reported.add(id)
    problems.push(name === undefined ? { key } : { key, values: { name } })
  }

  for (const file of incoming) {
    if (file.type !== 'slides') {
      files.push(file)
      continue
    }
    if (slidesNeedPdf(file.name)) {
      report(SLIDES_NEED_PDF)
      continue
    }
    const storageName = slideStorageName(file.name)
    if (seenNames.has(storageName)) {
      report(DUPLICATE_SLIDES, file.name)
      continue
    }
    seenNames.add(storageName)
    files.push(file)
  }

  return { files, problems }
}
