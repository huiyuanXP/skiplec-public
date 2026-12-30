import { useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlButton, controlDangerButton } from '@/components/ui/controls'
import { contentLabel } from '@/lib/contentLabel'

export function RevokeShareDialog({
  title,
  busy,
  cancel,
  confirm,
}: {
  title: string
  busy: boolean
  cancel: () => void
  confirm: () => void
}) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const modal = dialog.current
    modal?.showModal()
    return () => modal?.close()
  }, [])
  return (
    <dialog
      ref={dialog}
      aria-labelledby="revoke-title"
      onCancel={(event) => {
        event.stopPropagation()
        event.preventDefault()
        if (!busy) cancel()
      }}
      onClose={() => {
        if (busy) dialog.current?.showModal()
      }}
      className="m-auto w-[min(26rem,90vw)] rounded-lg bg-card p-6 text-foreground shadow-lg ring-1 ring-border backdrop:bg-black/40"
    >
      <h2 id="revoke-title" className="font-serif text-xl">
        {t('Revoke public link?')}
      </h2>
      <p {...contentLabel(title)} className="my-3 break-words font-medium">
        {title}
      </p>
      <p className="text-sm text-muted-foreground">
        {t('This link will stop working permanently. Sharing again creates a new link.')}
      </p>
      <div className="mt-6 flex justify-end gap-3">
        <Tooltip>
          <button className={controlButton} disabled={busy} onClick={cancel}>
            {t('Cancel')}
          </button>
        </Tooltip>
        <Tooltip>
          <button className={controlDangerButton} disabled={busy} onClick={confirm}>
            {t('Revoke link')}
          </button>
        </Tooltip>
      </div>
    </dialog>
  )
}
