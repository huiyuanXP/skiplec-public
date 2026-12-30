import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Download } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { controlButton, controlSegmentButton, controlSegmentTrack } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { PaperReaderAnnotationsOverview } from '../../pages/PaperReader/PaperReaderAnnotationsOverview'
import { PaperReaderLensPanel } from '../../pages/PaperReader/PaperReaderLensPanel'

export default function PaperNotesPanel(props: PropsRuntime<'paper.panel'>) {
  const { t } = useTranslation()
  const { scope, onScopeChange, exportDisabled, onExport, overview } = props.notes
  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className={cn(controlSegmentTrack, 'grid grid-cols-2 gap-1')}>
          <button
            type="button"
            onClick={() => onScopeChange('paper')}
            aria-pressed={scope === 'paper'}
            className={controlSegmentButton}
          >
            {t('This paper')}
          </button>
          <button
            type="button"
            onClick={() => onScopeChange('all')}
            aria-pressed={scope === 'all'}
            className={controlSegmentButton}
          >
            {t('All papers')}
          </button>
        </div>
        {scope === 'paper' && (
          <button
            type="button"
            onClick={onExport}
            disabled={exportDisabled}
            className={cn(controlButton, 'text-xs')}
          >
            <Download />
            {t('Export Markdown')}
          </button>
        )}
      </div>
      {scope === 'all' ? (
        <PaperReaderAnnotationsOverview {...overview} />
      ) : (
        <PaperReaderLensPanel {...props.lens} view="notes" />
      )}
    </>
  )
}
