export const OUTPUT_LANGUAGES = [
  { value: '中文', label: 'Chinese (中文)' },
  { value: 'English', label: 'English' },
  { value: '日本語', label: 'Japanese (日本語)' },
  { value: '한국어', label: 'Korean (한국어)' },
  { value: 'Español', label: 'Spanish (Español)' },
  { value: 'Français', label: 'French (Français)' },
  { value: 'Deutsch', label: 'German (Deutsch)' },
]

const LANGUAGE_STORAGE_KEY = 'skiplec.newNoteLanguage'
const TERMS_STORAGE_KEY = 'skiplec.newNoteTermsAccepted'

/** Output language for a new note when the user has not chosen one. */
export function defaultOutputLanguage(interfaceLanguage: string | undefined): string {
  return interfaceLanguage?.startsWith('zh') ? '中文' : 'English'
}

/** The language the user last chose, or null so the dialog follows the interface language. */
export function getNewNoteLanguage(): string | null {
  try {
    const stored = localStorage.getItem(LANGUAGE_STORAGE_KEY)
    return OUTPUT_LANGUAGES.some(({ value }) => value === stored) ? stored : null
  } catch {
    return null
  }
}

export function setNewNoteLanguage(language: string): void {
  try {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, language)
  } catch {
    // Storage can be unavailable (private mode); the choice then lasts for this page load only.
  }
}

/** Whether a self-hosted user already confirmed the terms on an earlier submission. */
export function getNewNoteTermsAccepted(): boolean {
  try {
    return localStorage.getItem(TERMS_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

export function setNewNoteTermsAccepted(): void {
  try {
    localStorage.setItem(TERMS_STORAGE_KEY, 'true')
  } catch {
    // Storage can be unavailable (private mode); the user then confirms the terms on each note.
  }
}
