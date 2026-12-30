import { useTranslation } from 'react-i18next'
import { ArrowLeft } from 'lucide-react'
import { controlButton, controlIconButton } from '../../components/ui/controls'
import { Tooltip } from '../../components/ui/Tooltip'
import { cn } from '../../lib/utils'
import type { AdminMaterialItem } from '../../services/api/adminApi'
import { getPreviewType, getFileName } from './adminUtils'
import { contentLabel } from '@/lib/contentLabel'

interface MaterialPreviewProps {
  material: AdminMaterialItem
  onClose: () => void
}

export function MaterialPreview({ material, onClose }: MaterialPreviewProps) {
  const { t } = useTranslation()
  const type = getPreviewType(material.name)
  const fileName = getFileName(material.name)

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="flex items-center gap-3 border-b border-border px-6 py-2">
        <Tooltip>
          <button type="button" onClick={onClose} className={controlIconButton} aria-label={t('Back')}>
            <ArrowLeft className="size-4" aria-hidden="true" />
          </button>
        </Tooltip>
        <span {...contentLabel(fileName)} className="truncate text-sm text-foreground">
          {fileName}
        </span>
      </div>

      {/* Preview area */}
      <div className="flex flex-1 items-center justify-center overflow-hidden bg-background">
        {type === 'pdf' && material.url && (
          <iframe src={material.url} className="h-full w-full border-none" title={fileName} />
        )}

        {type === 'video' && material.url && (
          <video src={material.url} controls className="max-h-full max-w-full">
            <track kind="captions" />
          </video>
        )}

        {type === 'image' && material.url && (
          <img src={material.url} alt={fileName} className="max-h-full max-w-full object-contain" />
        )}

        {(type === 'other' || !material.url) && (
          <div className="flex min-w-0 max-w-full flex-col items-center gap-2 px-4 text-center">
            <p className="text-sm text-muted-foreground">{t('Preview not available')}</p>
            {material.url && (
              <a
                {...contentLabel(fileName)}
                href={material.url}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(controlButton, 'max-w-full')}
              >
                <span className="truncate">{t('Download {{name}}', { name: fileName })}</span>
              </a>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
