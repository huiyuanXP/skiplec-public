import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Download, Loader2, MoreHorizontal, Type } from 'lucide-react'
import { MENU_ITEM_CLASS, MenuButton } from '@/components/ui/Menu'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { noteLabel } from '@/components/sidebarNotes'
import { HtmlNoteView } from './types'
import { GeneratingNote } from '../../types'
import { DownloadNoteDialog, type DownloadNoteDialogProps } from './DownloadNoteDialog'
import type { SlotRender } from '../../platform/slots'

interface NoteToolbarProps {
  /** Keeps the download button in the More actions menu; an export in flight still shows its progress button. */
  compact?: boolean
  selectedNote: HtmlNoteView | null
  selectedGeneratingNote: GeneratingNote | undefined
  isDownloading: boolean
  onDownloadNote: NonNullable<DownloadNoteDialogProps['onDownload']>
  notes?: HtmlNoteView[]
  onDownloadBatch?: DownloadNoteDialogProps['onDownloadBatch']
  onRegenerateNote: () => void
  /** Opens the recording enrichment dialog; offered on markdown notes the user owns. */
  onEnrichNote?: () => void
  onShareNote: () => void
  /** Opens the list of saved versions and their diffs; offered on markdown notes. */
  onOpenHistory?: () => void
  /** Opens the formatting and font size popover when its trigger is folded into this menu. */
  onOpenFormat?: () => void
  canReconnectSharedMedia?: boolean
  onReconnectSharedMedia?: () => void
  renderSlot?: SlotRender
}

export function NoteToolbar({
  compact = false,
  selectedNote,
  selectedGeneratingNote,
  isDownloading,
  onDownloadNote,
  notes,
  onDownloadBatch,
  onRegenerateNote,
  onEnrichNote,
  onShareNote,
  onOpenHistory,
  onOpenFormat,
  canReconnectSharedMedia = false,
  onReconnectSharedMedia,
  renderSlot,
}: NoteToolbarProps): JSX.Element | null {
  const { t } = useTranslation()
  const [isDownloadDialogOpen, setIsDownloadDialogOpen] = useState(false)

  if (!selectedNote || selectedGeneratingNote) return null

  const openDownload = () => setIsDownloadDialogOpen(true)

  return (
    <>
      {(!compact || isDownloading) && (
        <Tooltip>
          <button
            type="button"
            onClick={openDownload}
            disabled={isDownloading}
            className={controlBandButton}
            aria-label={t('Download')}
          >
            {isDownloading ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Download aria-hidden="true" />}
          </button>
        </Tooltip>
      )}
      <MenuButton
        label={t('More actions')}
        menuLabel={t('More actions')}
        rootClassName="relative shrink-0"
        className={`${controlBandButton} aria-expanded:bg-foreground/15 aria-expanded:text-foreground`}
        menu={(closeMenu) => (
          <>
            {onOpenFormat && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={MENU_ITEM_CLASS}
                onClick={() => {
                  closeMenu()
                  onOpenFormat()
                }}
              >
                <span
                  className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4"
                  aria-hidden="true"
                >
                  <Type />
                </span>
                <span className="min-w-0 flex-1 truncate">{t('Formatting')}</span>
              </button>
            )}
            {renderSlot?.('note.toolbarAction', {
              t,
              selectedNote,
              compact,
              isDownloading,
              closeMenu,
              onShareNote,
              onOpenHistory,
              canReconnectSharedMedia,
              onReconnectSharedMedia,
              onRegenerateNote,
              onEnrichNote,
              openDownload,
            })}
          </>
        )}
      >
        <MoreHorizontal aria-hidden="true" />
      </MenuButton>
      {isDownloadDialogOpen && (
        <DownloadNoteDialog
          title={noteLabel(selectedNote)}
          onClose={() => setIsDownloadDialogOpen(false)}
          onDownload={onDownloadNote}
          notes={notes}
          selectedNoteId={selectedNote.id}
          onDownloadBatch={onDownloadBatch}
        />
      )}
    </>
  )
}
