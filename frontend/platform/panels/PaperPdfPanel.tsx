import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useTranslation } from 'react-i18next'
import { SidebarPdfViewer } from '../../components/SidebarPdfViewer/SidebarPdfViewer'

export default function PaperPdfPanel(props: PropsRuntime<'paper.panel'>) {
  const { t } = useTranslation()
  const { url, ...viewer } = props.pdf
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {url ? (
        <SidebarPdfViewer key={url} pdfUrl={url} {...viewer} />
      ) : (
        <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
          {t('Select a paper with an available PDF.')}
        </div>
      )}
    </div>
  )
}
