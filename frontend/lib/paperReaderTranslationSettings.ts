import { apiService } from '../services/api'
import type { PaperReaderTranslationOptionsResponse } from '../services/api/types'

export interface PaperReaderTranslationSettings {
  translateTables: boolean
  translateMineruNonTranslatableText: boolean
  tableSkipWordThreshold: number
  forceTranslateTableHeaderEdges: boolean
}

export const PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY = 'paper-reader-translation-settings'
export const PAPER_READER_TRANSLATION_SETTINGS_MIGRATION_KEY = 'paper-reader-translation-settings-default-migrated'
export const PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT = 'paper-reader-translation-settings-changed'

export const DEFAULT_PAPER_READER_TRANSLATION_SETTINGS: PaperReaderTranslationSettings = {
  translateTables: true,
  translateMineruNonTranslatableText: false,
  tableSkipWordThreshold: 3,
  forceTranslateTableHeaderEdges: true,
}

function readStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  return window.localStorage ?? null
}

function normalizeSettings(value: unknown): PaperReaderTranslationSettings {
  if (!value || typeof value !== 'object') return DEFAULT_PAPER_READER_TRANSLATION_SETTINGS
  const raw = value as Partial<PaperReaderTranslationSettings>
  const parsedThreshold = Number(raw.tableSkipWordThreshold)
  return {
    translateTables:
      typeof raw.translateTables === 'boolean'
        ? raw.translateTables
        : DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.translateTables,
    translateMineruNonTranslatableText:
      typeof raw.translateMineruNonTranslatableText === 'boolean'
        ? raw.translateMineruNonTranslatableText
        : DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.translateMineruNonTranslatableText,
    tableSkipWordThreshold: Number.isFinite(parsedThreshold)
      ? Math.max(0, Math.floor(parsedThreshold))
      : DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.tableSkipWordThreshold,
    forceTranslateTableHeaderEdges:
      typeof raw.forceTranslateTableHeaderEdges === 'boolean'
        ? raw.forceTranslateTableHeaderEdges
        : DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.forceTranslateTableHeaderEdges,
  }
}

function fromApiSettings(settings: PaperReaderTranslationOptionsResponse): PaperReaderTranslationSettings {
  return normalizeSettings({
    translateTables: settings.translate_tables,
    translateMineruNonTranslatableText: settings.translate_mineru_non_translatable_text,
    tableSkipWordThreshold: settings.table_skip_word_threshold,
    forceTranslateTableHeaderEdges: settings.force_translate_table_header_edges,
  })
}

function toApiSettings(
  settings: Partial<PaperReaderTranslationSettings>,
): Partial<PaperReaderTranslationOptionsResponse> {
  const api: Partial<PaperReaderTranslationOptionsResponse> = {}
  if (settings.translateTables !== undefined) api.translate_tables = settings.translateTables
  if (settings.translateMineruNonTranslatableText !== undefined) {
    api.translate_mineru_non_translatable_text = settings.translateMineruNonTranslatableText
  }
  if (settings.tableSkipWordThreshold !== undefined) {
    const parsedThreshold = Number(settings.tableSkipWordThreshold)
    api.table_skip_word_threshold = Number.isFinite(parsedThreshold)
      ? Math.max(0, Math.floor(parsedThreshold))
      : DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.tableSkipWordThreshold
  }
  if (settings.forceTranslateTableHeaderEdges !== undefined) {
    api.force_translate_table_header_edges = settings.forceTranslateTableHeaderEdges
  }
  return api
}

function writeLocalSettings(settings: PaperReaderTranslationSettings): PaperReaderTranslationSettings {
  const normalized = normalizeSettings(settings)
  const storage = readStorage()
  storage?.setItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY, JSON.stringify(normalized))
  storage?.setItem(PAPER_READER_TRANSLATION_SETTINGS_MIGRATION_KEY, '1')
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT, { detail: normalized }))
  }
  return normalized
}

export function loadPaperReaderTranslationSettings(): PaperReaderTranslationSettings {
  try {
    const storage = readStorage()
    const raw = storage?.getItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY)
    if (!storage || !raw) return DEFAULT_PAPER_READER_TRANSLATION_SETTINGS
    const parsed: unknown = JSON.parse(raw)
    const settings = normalizeSettings(parsed)
    if (storage.getItem(PAPER_READER_TRANSLATION_SETTINGS_MIGRATION_KEY) === '1') return settings
    const storedBypass =
      parsed && typeof parsed === 'object'
        ? (parsed as { translateMineruNonTranslatableText?: unknown }).translateMineruNonTranslatableText
        : undefined
    const migrated =
      storedBypass === true ? { ...settings, translateMineruNonTranslatableText: false } : settings
    if (storedBypass === true) {
      storage.setItem(PAPER_READER_TRANSLATION_SETTINGS_STORAGE_KEY, JSON.stringify(migrated))
    }
    storage.setItem(PAPER_READER_TRANSLATION_SETTINGS_MIGRATION_KEY, '1')
    return migrated
  } catch {
    return DEFAULT_PAPER_READER_TRANSLATION_SETTINGS
  }
}

export function savePaperReaderTranslationSettings(
  settings: PaperReaderTranslationSettings,
): PaperReaderTranslationSettings {
  return writeLocalSettings(settings)
}

export async function loadPaperReaderTranslationSettingsFromApi(): Promise<PaperReaderTranslationSettings> {
  const persisted = fromApiSettings(await apiService.getPaperReaderTranslationOptions())
  return writeLocalSettings(persisted)
}

export async function persistPaperReaderTranslationSettings(
  changes: Partial<PaperReaderTranslationSettings>,
): Promise<PaperReaderTranslationSettings> {
  const persisted = fromApiSettings(await apiService.savePaperReaderTranslationOptions(toApiSettings(changes)))
  return writeLocalSettings(persisted)
}

export function countEnglishWhitespaceWords(text: string): number {
  const normalized = text.trim()
  if (!normalized) return 0
  return normalized.split(/\s+/).filter(Boolean).length
}
