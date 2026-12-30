import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { contentLabel } from '@/lib/contentLabel'

export const TRASH_RECOVERY =
  'Moves to Trash and can be restored for 7 days. When your history storage is full, the oldest items are deleted sooner.'
export const UNSAVED_RECOVERY =
  'If this version was not saved, you cannot restore it after deletion. If an earlier version was saved, it moves to Trash and can be restored for 7 days. When your history storage is full, the oldest items are deleted sooner.'

const RECOVERY = { trash: TRASH_RECOVERY, unsaved: UNSAVED_RECOVERY, permanent: 'This cannot be undone.' }

interface DeleteConfirmDialogProps {
  isOpen: boolean
  noteTitle: string
  titleMaxLength?: number
  isDeleting: boolean
  dialogTitle?: string
  recovery: keyof typeof RECOVERY
  description?: string
  onConfirm: () => void
  onCancel: () => void
}

export function DeleteConfirmDialog({
  isOpen,
  noteTitle,
  titleMaxLength,
  isDeleting,
  dialogTitle,
  recovery,
  description,
  onConfirm,
  onCancel,
}: DeleteConfirmDialogProps): JSX.Element | null {
  const { t } = useTranslation()

  if (!isOpen) return null

  return (
    <ModalFrame
      title={t(dialogTitle ?? 'Delete Note')}
      onClose={onCancel}
      busy={isDeleting}
      className="max-w-md"
      footer={
        <>
          <Button variant="outline" onClick={onCancel} disabled={isDeleting}>
            {t('Cancel')}
          </Button>
          <Button variant="destructive" onClick={onConfirm} disabled={isDeleting}>
            {isDeleting ? (
              <>
                <span className="size-4 animate-spin rounded-full border-2 border-destructive-foreground/30 border-t-destructive-foreground" />
                {t('Deleting...')}
              </>
            ) : (
              t('Delete')
            )}
          </Button>
        </>
      }
    >
      <p className="text-sm text-muted-foreground">
        {t('Are you sure you want to delete')}{' '}
        <span {...contentLabel(noteTitle)} className="font-medium text-foreground">
          "{noteTitle.slice(0, titleMaxLength)}"
        </span>
        ?
      </p>
      {description && <p className="mt-2 text-sm text-muted-foreground">{t(description)}</p>}
      <p className="mt-2 text-sm text-muted-foreground">{t(RECOVERY[recovery])}</p>
    </ModalFrame>
  )
}
