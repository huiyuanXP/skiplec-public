import i18n from 'i18next'

const TASK_TYPE_KEYS: Record<string, string> = {
  slides: 'Slides',
  recording: 'Recording',
  note_generation: 'Note generation',
  paper_parse: 'Paper parse',
}

export function taskTypeName(taskType: string, t: (key: string) => string): string {
  const key = TASK_TYPE_KEYS[taskType]
  return key ? t(key) : taskType
}

// Dates and numbers follow the interface language, which may differ from the browser's.
function uiLanguage(): string | undefined {
  return i18n.resolvedLanguage || i18n.language
}

export function formatDateTime(value: string): string {
  if (!value) return '—'
  return new Date(value).toLocaleString(uiLanguage())
}

export function formatInteger(value: number): string {
  return value.toLocaleString(uiLanguage())
}

export function formatSpend(value: number): string {
  return value.toFixed(2)
}
