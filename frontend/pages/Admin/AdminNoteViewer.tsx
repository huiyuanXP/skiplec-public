import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { watchHtmlNoteFonts } from '@/lib/htmlNoteFonts'
import { TiptapEditor } from '../../components/TiptapEditor'
import { markdownToHtml } from '../../utils/markdownConverter'
import { API_BASE_URL } from '../../services/api'
import type { AdminNoteContent } from '../../services/api/adminApi'

interface AdminNoteViewerProps {
  username: string
  taskId: string
  content: AdminNoteContent | null
  loading: boolean
}

export function AdminNoteViewer({ username, taskId, content, loading }: AdminNoteViewerProps) {
  const { t } = useTranslation()
  const basePath = `${API_BASE_URL}/admin/notes/${encodeURIComponent(username)}/${encodeURIComponent(taskId)}/file/`

  const [htmlFrame, setHtmlFrame] = useState<HTMLIFrameElement | null>(null)
  useEffect(() => (htmlFrame ? watchHtmlNoteFonts(htmlFrame) : undefined), [htmlFrame])

  if (loading) {
    return (
      <p role="status" className="py-16 text-center text-sm text-muted-foreground">
        {t('Loading data…')}
      </p>
    )
  }

  if (!content) {
    return <p className="py-16 text-center text-sm text-muted-foreground">{t('No note content available')}</p>
  }

  // HTML notes: render the content directly in an iframe via srcDoc
  // (can't use /html_notes/ endpoint — it's user-scoped)
  if (content.format === 'html') {
    // Rewrite relative resource paths in the HTML to use admin endpoint
    const rewrittenHtml = content.content.replace(
      /src="(?!https?:\/\/|data:)([^"]+)"/g,
      (_, src) => `src="${basePath}${encodeURI(src)}"`,
    )
    return (
      <iframe
        ref={setHtmlFrame}
        srcDoc={rewrittenHtml}
        className="h-full w-full border-none bg-background"
        sandbox="allow-same-origin"
        title={t('Note Preview')}
      />
    )
  }

  // Markdown: convert to HTML and render with TiptapEditor (same as HtmlNotes)
  const htmlContent = markdownToHtml(content.content).replace(
    /src="(?!https?:\/\/|data:)([^"]+)"/g,
    (_, src) => `src="${basePath}${encodeURI(src)}"`,
  )

  return (
    <div className="bg-background h-full">
      <TiptapEditor
        content={htmlContent}
        contentType="html"
        editable={false}
        taskId={taskId}
        autoSaveEnabled={false}
        lazyImages={true}
        showSaveStatus={false}
        imageBaseUrl={basePath}
        citationBasePath={basePath}
        ariaLabel={t('Admin note viewer')}
        className="min-h-[400px]"
      />
    </div>
  )
}
