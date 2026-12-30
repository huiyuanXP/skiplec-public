import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

// Keep every PDF.js entry point on the same locally bundled worker version.
export const PDF_WORKER_URL = pdfWorkerUrl
