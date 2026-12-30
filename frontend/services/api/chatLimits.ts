/** Chat scope and attachment limits mirrored from the backend request schema. */
export const MAX_CHAT_ATTACHMENTS = 10
export const MAX_SCOPE_NOTES = 50
export const MAX_SCOPE_COURSES = 10
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024

export const TEXT_ONLY_MODEL_MARKERS = [
  'gpt-3.5',
  'text-',
  'text-davinci',
  'deepseek-chat',
  'deepseek-reasoner',
  'o1-mini',
  'o1-preview',
]

const MODEL_ID_DELIMITERS = '/:-'

export const IMAGE_REJECTION_MESSAGE =
  'This model cannot read image attachments. Choose a vision-capable model or remove the images, then try again.'

function markerMatches(normalized: string, marker: string): boolean {
  let searchFrom = 0
  let index = normalized.indexOf(marker, searchFrom)
  while (index !== -1) {
    if (index === 0 || MODEL_ID_DELIMITERS.includes(normalized[index - 1])) return true
    searchFrom = index + 1
    index = normalized.indexOf(marker, searchFrom)
  }
  return false
}

export function modelAcceptsImages(modelId: string): boolean {
  const normalized = (modelId || '').trim().toLowerCase()
  return !TEXT_ONLY_MODEL_MARKERS.some((marker) => markerMatches(normalized, marker))
}
