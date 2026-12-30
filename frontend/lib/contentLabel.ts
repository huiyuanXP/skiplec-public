import { contentLanguage } from './contentLanguage'

/** Apply to the existing label so truncation and search highlights share the full text's language. */
export function contentLabel(text: string | null | undefined) {
  return { lang: contentLanguage(text ?? '') }
}
