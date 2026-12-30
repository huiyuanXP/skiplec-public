import React from 'react'
import ReactDOM from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import MarkdownRenderer from '../frontend/components/MarkdownRenderer'
import { NotificationContainer, NotificationProvider } from '../frontend/components/NotificationSystem'
import { NoteToolbar } from '../frontend/pages/HtmlNotes/NoteToolbar'
import { useNoteDownload } from '../frontend/pages/HtmlNotes/useNoteDownload'
import type { HtmlNoteView } from '../frontend/pages/HtmlNotes/types'
import '../frontend/index.css'

void i18n
  .use(initReactI18next)
  .init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: {} } }, interpolation: { escapeValue: false } })

const content =
  '# Explore, learn, and remember\n\nA complete local reading workspace. Keep a complete local reading workspace nearby.\n\n## Formula\n\n$$\\sum_{i=1}^{n} x_i = \\frac{n(n+1)}{2}$$\n\nSee <span data-citation data-hash="paper" data-page="2">p.2</span> and <span data-citation data-hash="second" data-page="3">second p.3</span>.\n\n![Diagram](images/figure.svg)\n\n![External diagram](https://example.test/external.svg)\n\n| Concept | Detail |\n| --- | --- |\n| Offline | Embedded PDF and formulas |'
const note: HtmlNoteView = {
  id: 'offline-smoke',
  taskId: 'offline-smoke',
  title: '离线阅读 · Bandit Notes',
  htmlContent: '',
  fileName: 'note.md',
  noteType: 'markdown',
  chats: [],
  createdAt: new Date('2026-10-06'),
}
const secondNote: HtmlNoteView = {
  id: 'second-smoke',
  taskId: 'second-smoke',
  title: '第二篇 · Batch Search',
  htmlContent: '',
  fileName: 'second.md',
  noteType: 'markdown',
  chats: [],
  createdAt: new Date('2026-10-07'),
}
const pdfEntries = [
  { hash: 'paper', originalName: 'Bandits.pdf', hashName: 'paper.pdf', pages: 4 },
  { hash: 'second', originalName: 'Appendix.pdf', hashName: 'second.pdf', pages: 4 },
]

export function NoteDownloadSmoke(): JSX.Element {
  const { isDownloading, handleDownloadNote, handleDownloadBatch } = useNoteDownload(
    note,
    { current: null },
    { task_id: note.taskId, content, format: 'markdown', version: 1, updated_at: null },
  )
  return (
    <main className="min-h-screen bg-background text-foreground">
      <header className="flex items-center justify-between border-b border-foreground/10 px-8 py-5">
        <h1 className="font-serif text-xl">{note.title}</h1>
        <NoteToolbar
          selectedNote={note}
          selectedGeneratingNote={undefined}
          isDownloading={isDownloading}
          onDownloadNote={handleDownloadNote}
          notes={[note, secondNote]}
          onDownloadBatch={handleDownloadBatch}
          onRegenerateNote={() => undefined}
          onShareNote={() => undefined}
        />
      </header>
      <section className="mx-auto max-w-4xl p-10">
        <MarkdownRenderer
          content={content}
          baseImagePath="/api/html_notes/task/offline-smoke/file/"
          pdfEntries={pdfEntries}
        />
      </section>
      <NotificationContainer />
    </main>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('Note download smoke root is missing')
ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <NotificationProvider>
      <NoteDownloadSmoke />
    </NotificationProvider>
  </React.StrictMode>,
)
