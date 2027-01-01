import { MENU_ITEM_CLASS } from '@/components/ui/Menu'
import { useTranslation } from 'react-i18next'
import { AudioLines, Download, History, RefreshCw, Share2, Upload } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlPrimaryButton } from '@/components/ui/controls'
import type { TermActionOwner, ToolbarActionOwner } from './slots'

export function ExplainAction({ t, explain }: TermActionOwner) {
  const running = explain.status === 'running'
  return (
    <Tooltip>
      <button
        type="button"
        className={controlPrimaryButton}
        disabled={running}
        aria-expanded={explain.status === 'ready' ? explain.open : undefined}
        onClick={explain.activate}
      >
        {running ? t('Explaining…') : explain.status === 'failed' ? t('Retry') : explain.open ? t('Hide explanation') : t('Explain in detail')}
      </button>
    </Tooltip>
  )
}

export function ToolbarItem({
  label,
  icon: Icon,
  run,
}: {
  label: string
  icon: typeof Share2
  run: () => void
}) {
  const { t } = useTranslation()
  return (
    <button
      role="menuitem"
      type="button"
      tabIndex={-1}
      className={MENU_ITEM_CLASS}
      onClick={() => {
        run()
      }}
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4" aria-hidden="true">
        <Icon />
      </span>
      <span className="min-w-0 flex-1 truncate">{t(label)}</span>
    </button>
  )
}

export function ShareAction(props: ToolbarActionOwner) {
  return (
    <ToolbarItem
      label="Share"
      icon={Share2}
      run={() => {
        props.closeMenu()
        props.onShareNote()
      }}
    />
  )
}

export function VersionHistoryAction(props: ToolbarActionOwner) {
  if (props.selectedNote.noteType !== 'markdown' || !props.onOpenHistory) return null
  return (
    <ToolbarItem
      label="Version history"
      icon={History}
      run={() => {
        props.closeMenu()
        props.onOpenHistory?.()
      }}
    />
  )
}

export function ReconnectSharedMediaAction(props: ToolbarActionOwner) {
  if (!props.canReconnectSharedMedia || !props.onReconnectSharedMedia) return null
  return (
    <ToolbarItem
      label="Upload Files"
      icon={Upload}
      run={() => {
        props.closeMenu()
        props.onReconnectSharedMedia?.()
      }}
    />
  )
}

export function RegenerateAction(props: ToolbarActionOwner) {
  return (
    <ToolbarItem
      label="Regenerate"
      icon={RefreshCw}
      run={() => {
        props.closeMenu()
        props.onRegenerateNote()
      }}
    />
  )
}

export function EnrichAction(props: ToolbarActionOwner) {
  const canEnrich = props.selectedNote.noteType === 'markdown' && !props.selectedNote.sharedSourceTaskId
  if (!canEnrich || !props.onEnrichNote) return null
  return (
    <ToolbarItem
      label="Enrich with recording"
      icon={AudioLines}
      run={() => {
        props.closeMenu()
        props.onEnrichNote?.()
      }}
    />
  )
}

export function DownloadAction(props: ToolbarActionOwner) {
  if (!props.compact || props.isDownloading) return null
  return (
    <ToolbarItem
      label="Download"
      icon={Download}
      run={() => {
        props.closeMenu()
        props.openDownload()
      }}
    />
  )
}
