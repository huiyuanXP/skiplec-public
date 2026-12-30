import { FileText } from 'lucide-react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SidebarPdfViewer } from '../../components/SidebarPdfViewer/SidebarPdfViewer'
import { PlaceholderPanel } from '../../components/Workbench/PlaceholderPanel'

export default function PdfPanel(props: PropsRuntime<'workbench.panel'>) {
  const { t, pdf } = props
  return pdf.url ? (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <SidebarPdfViewer
        key={pdf.url}
        pdfUrl={pdf.url}
        jumpRequest={pdf.jumpRequest}
        onPageChange={pdf.onPageChange}
        onMissingRetry={pdf.onMissingRetry}
        mineruPages={pdf.mineruPages}
        onBlockHover={pdf.onBlockHover}
        onBlockClick={pdf.onBlockClick}
      />
    </div>
  ) : (
    <PlaceholderPanel icon={FileText} title={t('PDF Viewer')} description={t('No PDF available')} />
  )
}
