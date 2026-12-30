import workerSource from 'pdfjs-dist/build/pdf.worker.min.mjs?raw'
export const PDF_WORKER_URL = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }))
