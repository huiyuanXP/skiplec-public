import { getDocument as loadDocument } from 'pdfjs-dist/build/pdf.mjs'
import type { DocumentInitParameters } from 'pdfjs-dist/types/src/display/api'
import { cmaps, fonts } from 'virtual:offline-pdf-resources'
export * from '../lib/pdfjsCompat'

export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}

class EmbeddedCMapReader {
  async fetch({ name }: { name: string }) {
    if (!cmaps[name]) throw new Error(`Missing embedded PDF character map: ${name}`)
    return { cMapData: decodeBase64(cmaps[name]), compressionType: 1 }
  }
}
class EmbeddedStandardFontReader {
  async fetch({ filename }: { filename: string }) {
    if (!fonts[filename]) throw new Error(`Missing embedded PDF font: ${filename}`)
    return decodeBase64(fonts[filename])
  }
}

export function getDocument(parameters: DocumentInitParameters) {
  return loadDocument({
    ...parameters,
    useWorkerFetch: false,
    isEvalSupported: false,
    CMapReaderFactory: EmbeddedCMapReader,
    StandardFontDataFactory: EmbeddedStandardFontReader,
  })
}
