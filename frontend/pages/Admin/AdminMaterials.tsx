import { useState, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '../../lib/utils'
import type { AdminMaterialItem } from '../../services/api/adminApi'
import { controlChip, focusRing, rowList } from '../../components/ui/controls'
import { getFileName, getFileExt, isFrameImage } from './adminUtils'

interface AdminMaterialsProps {
  materials: AdminMaterialItem[]
  loading: boolean
  selectedMaterial?: AdminMaterialItem | null
  onSelectMaterial?: (material: AdminMaterialItem) => void
}

/** Intermediate parsing artifacts — not useful for admin inspection */
const ARTIFACT_FILENAME_PATTERNS = [
  /^page_\d+\.json$/,
  /^page_\d+\.png$/,
  /^all_pages\.json$/,
  /^pdf_manifest\.json$/,
  /^frame_\d+[_.]\d+\.\w+$/,
  /^transcription.*\.json$/,
  /\.input\.json$/,
]

function isSourceFile(name: string): boolean {
  if (name.includes('/frames/') || /^(\.artifacts|note_parts)\//.test(name)) return false
  const fileName = name.split('/').pop() || name
  return !ARTIFACT_FILENAME_PATTERNS.some((pattern) => pattern.test(fileName))
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function FrameGallery({
  frames,
  selectedMaterial,
  onSelectMaterial,
}: {
  frames: AdminMaterialItem[]
  selectedMaterial?: AdminMaterialItem | null
  onSelectMaterial?: (material: AdminMaterialItem) => void
}) {
  const { t } = useTranslation()
  const [isOpen, setIsOpen] = useState(false)
  // Only show images, not JSON analysis files
  const imageFrames = useMemo(() => frames.filter((f) => /\.jpe?g$/i.test(f.name)), [frames])

  if (imageFrames.length === 0) return null

  return (
    <div className="mt-3">
      <button type="button" onClick={() => setIsOpen(!isOpen)} className={cn(controlChip, 'w-full')}>
        {isOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        <span>{t('Frames ({{total}})', { total: imageFrames.length })}</span>
      </button>

      {isOpen && (
        <div className="mt-2 grid grid-cols-3 gap-1">
          {imageFrames.map((frame) => (
            <button
              key={frame.name}
              type="button"
              onClick={() => onSelectMaterial?.(frame)}
              className={cn(
                'aspect-video overflow-hidden rounded-md ring-1 transition-all',
                selectedMaterial?.name === frame.name
                  ? 'ring-2 ring-foreground/50'
                  : 'ring-foreground/20 hover:ring-foreground/40',
              )}
            >
              {frame.url ? (
                <img
                  src={frame.url}
                  alt={getFileName(frame.name)}
                  className="h-full w-full object-cover"
                  loading="lazy"
                />
              ) : (
                <div
                  {...contentLabel(getFileName(frame.name))}
                  className="flex h-full items-center justify-center bg-foreground/5 text-[8px] text-muted-foreground"
                >
                  {getFileName(frame.name)}
                </div>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function AdminMaterials({ materials, loading, selectedMaterial, onSelectMaterial }: AdminMaterialsProps) {
  const { t } = useTranslation()
  const sourceFiles = useMemo(() => materials.filter((m) => isSourceFile(m.name)), [materials])
  const frameFiles = useMemo(() => materials.filter((m) => isFrameImage(m)), [materials])
  const headingClass = 'mb-3 font-serif text-sm font-medium text-foreground'

  if (loading) {
    return (
      <div className="p-4">
        <h3 className={headingClass}>{t('Materials')}</h3>
        <p role="status" className="text-sm text-muted-foreground">
          {t('Loading data…')}
        </p>
      </div>
    )
  }

  if (sourceFiles.length === 0 && frameFiles.length === 0) {
    return (
      <div className="p-4">
        <h3 className={headingClass}>{t('Materials')}</h3>
        <p className="text-xs text-muted-foreground">{t('No source files')}</p>
      </div>
    )
  }

  return (
    <div className="p-4">
      <h3 className={headingClass}>{t('Materials ({{total}})', { total: sourceFiles.length })}</h3>
      <ul className={rowList}>
        {sourceFiles.map((material) => {
          const fileName = getFileName(material.name)
          const isSelected = selectedMaterial?.name === material.name
          return (
            <li key={material.name}>
              <button
                type="button"
                aria-current={isSelected ? 'true' : undefined}
                onClick={() => onSelectMaterial?.(material)}
                className={cn(
                  'flex w-full flex-col px-2 py-2 text-left text-sm text-foreground transition-colors focus-visible:ring-inset',
                  focusRing,
                  isSelected ? 'bg-foreground/10' : 'hover:bg-foreground/[0.06]',
                )}
              >
                <span {...contentLabel(fileName)} className="w-full truncate">
                  {fileName}
                </span>
                <span className="w-full truncate text-xs text-muted-foreground">
                  {getFileExt(fileName)} · {formatFileSize(material.size)}
                </span>
              </button>
            </li>
          )
        })}
      </ul>

      <FrameGallery frames={frameFiles} selectedMaterial={selectedMaterial} onSelectMaterial={onSelectMaterial} />
    </div>
  )
}
