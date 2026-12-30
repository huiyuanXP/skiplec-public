function resolveDefaultStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/** One reading surface's show/hide choice, kept in localStorage under `storageKey`. */
export function translationVisibility(storageKey: string) {
  return {
    /** Translations are shown unless this reader chose to hide them. */
    load(storage: Pick<Storage, 'getItem'> | null = resolveDefaultStorage()): boolean {
      try {
        return storage?.getItem(storageKey) !== 'false'
      } catch {
        return true
      }
    },
    save(visible: boolean, storage: Pick<Storage, 'setItem'> | null = resolveDefaultStorage()): void {
      try {
        storage?.setItem(storageKey, String(visible))
      } catch {
        // Storage failures should never interrupt reading controls.
      }
    },
  }
}

export const { load: loadPaperReaderTranslationsVisible, save: savePaperReaderTranslationsVisible } =
  translationVisibility('paper-reader-translations-visible')
