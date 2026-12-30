import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ChevronDown,
  Download,
  Info,
  Languages,
  Loader2,
  Maximize2,
  MessageCircle,
  Minimize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Type,
} from 'lucide-react'
import { GlobalSearchButton } from '@/components/GlobalSearch'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'
import { OverflowMenu } from '@/components/ui/OverflowMenu'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlBandButton, rowList } from '@/components/ui/controls'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import {
  DEFAULT_PAPER_READER_FONT_SIZE,
  MAX_PAPER_READER_FONT_SIZE,
  MIN_PAPER_READER_FONT_SIZE,
} from '@/lib/paperReaderFontSize'
import { usePaperTranslateMenu, type PaperTranslation } from './PaperTranslateMenu'

export interface PaperInfoView {
  title: string
  fileName: string
  uploadedAt: string
  courseName: string | null
}

interface PaperToolbarProps {
  isMobile: boolean
  hasSelectedDocument: boolean
  translation: PaperTranslation
  searchOpen: boolean
  onOpenSearch: () => void
  readingFontSize: number
  onDecreaseReadingFontSize: () => void
  onIncreaseReadingFontSize: () => void
  onResetReadingFontSize: () => void
  markdownLayoutMode: 'contained' | 'full'
  onMarkdownLayoutModeChange: (mode: 'contained' | 'full') => void
  downloadDisabled: boolean
  onOpenDownload: () => void
  canReparse: boolean
  onReparse: () => void
  paperInfo: PaperInfoView | null
  onOpenChat: () => void
}

function PaperInfoDialog({ info, onClose }: { info: PaperInfoView; onClose: () => void }): JSX.Element {
  const { t } = useTranslation()
  const uploaded = info.uploadedAt ? new Date(info.uploadedAt).toLocaleString() : ''
  return (
    <ModalFrame title={t('Paper information')} onClose={onClose} className="max-w-md bg-popover">
      <dl className={cn(rowList, 'text-sm')}>
        <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3 py-2">
          <dt className="text-muted-foreground">{t('Name')}</dt>
          <dd {...contentLabel(info.title)} className="min-w-0 break-words">
            {info.title}
          </dd>
        </div>
        <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3 py-2">
          <dt className="text-muted-foreground">{t('File')}</dt>
          <dd className="min-w-0 break-all">{info.fileName || '—'}</dd>
        </div>
        <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3 py-2">
          <dt className="text-muted-foreground">{t('Uploaded')}</dt>
          <dd className="min-w-0">{uploaded || '—'}</dd>
        </div>
        {info.courseName && (
          <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3 py-2">
            <dt className="text-muted-foreground">{t('Course')}</dt>
            <dd {...contentLabel(info.courseName)} className="min-w-0 break-words">
              {info.courseName}
            </dd>
          </div>
        )}
      </dl>
    </ModalFrame>
  )
}

export function PaperToolbar({
  isMobile,
  hasSelectedDocument,
  translation,
  searchOpen,
  onOpenSearch,
  readingFontSize,
  onDecreaseReadingFontSize,
  onIncreaseReadingFontSize,
  onResetReadingFontSize,
  markdownLayoutMode,
  onMarkdownLayoutModeChange,
  downloadDisabled,
  onOpenDownload,
  canReparse,
  onReparse,
  paperInfo,
  onOpenChat,
}: PaperToolbarProps): JSX.Element {
  const { t } = useTranslation()
  const [infoOpen, setInfoOpen] = useState(false)
  const translateEntries = usePaperTranslateMenu(translation)

  const canDecrease = readingFontSize > MIN_PAPER_READER_FONT_SIZE
  const canIncrease = readingFontSize < MAX_PAPER_READER_FONT_SIZE
  const isDefaultFontSize = readingFontSize === DEFAULT_PAPER_READER_FONT_SIZE
  const resetFontLabel = t(
    isDefaultFontSize ? 'Font size {{size}}px (default)' : 'Reset font size to {{size}}px',
    { size: DEFAULT_PAPER_READER_FONT_SIZE },
  )
  const fontMenuEntries: MenuEntry[] = [
    {
      id: 'decrease-font-size',
      label: t('Decrease font size'),
      icon: <Minus aria-hidden="true" />,
      disabled: !canDecrease,
      keepOpen: true,
      onSelect: onDecreaseReadingFontSize,
    },
    {
      id: 'reset-font-size',
      label: resetFontLabel,
      icon: <RotateCcw aria-hidden="true" />,
      disabled: isDefaultFontSize,
      keepOpen: true,
      onSelect: onResetReadingFontSize,
    },
    {
      id: 'increase-font-size',
      label: t('Increase font size'),
      icon: <Plus aria-hidden="true" />,
      disabled: !canIncrease,
      keepOpen: true,
      onSelect: onIncreaseReadingFontSize,
    },
    { kind: 'separator', id: 'font-size-layout-separator' },
    {
      id: 'layout-contained',
      label: t('Use contained markdown layout'),
      icon: <Minimize2 aria-hidden="true" />,
      checked: markdownLayoutMode === 'contained',
      onSelect: () => onMarkdownLayoutModeChange('contained'),
    },
    {
      id: 'layout-full',
      label: t('Use full-width markdown layout'),
      icon: <Maximize2 aria-hidden="true" />,
      checked: markdownLayoutMode === 'full',
      onSelect: () => onMarkdownLayoutModeChange('full'),
    },
  ]

  const compactDownloadEntry: MenuEntry[] = isMobile
    ? [
        {
          id: 'download-paper',
          label: t('Download paper'),
          icon: <Download aria-hidden="true" />,
          disabled: downloadDisabled,
          onSelect: onOpenDownload,
        },
        { kind: 'separator', id: 'compact-download-separator' },
        { kind: 'heading', id: 'compact-font-heading', label: t('Font size {{size}}px', { size: readingFontSize }) },
        ...fontMenuEntries.map((entry, index): MenuEntry => {
          if (entry.kind === 'separator' || entry.kind === 'heading') return entry
          if (entry.kind === 'submenu') return entry
          return { ...entry, id: `compact-${index}-${entry.id}` }
        }),
        { kind: 'separator', id: 'compact-actions-separator' },
      ]
    : []

  const moreEntries: MenuEntry[] = [
    ...compactDownloadEntry,
    {
      id: 'paper-information',
      label: t('Paper information'),
      icon: <Info aria-hidden="true" />,
      disabled: !paperInfo,
      onSelect: () => setInfoOpen(true),
    },
    ...(canReparse
      ? [
          {
            id: 'reparse-paper',
            label: t('Reparse'),
            icon: <RefreshCw aria-hidden="true" />,
            onSelect: onReparse,
          } satisfies MenuEntry,
        ]
      : []),
  ]

  return (
    <div
      data-testid="paper-toolbar-actions"
      className="flex min-w-0 shrink-0 items-center gap-0.5"
    >
      <div role="group" aria-label={t('Translation')} className="flex shrink-0 items-center">
        <Tooltip shortcut="T" hint={translation.failureMessage ?? undefined}>
          <button
            type="button"
            onClick={translation.onToggleTranslateTool}
            disabled={translation.translateToolDisabled || !translation.translateToolAvailable}
            aria-label={t('Translate')}
            aria-pressed={translation.translateToolActive}
            data-translation-state={
              translation.failureMessage ? 'failed' : translation.running ? 'running' : undefined
            }
            data-translation-progress={
              translation.running ? `${translation.translatedCount}/${translation.totalCount}` : undefined
            }
            className={cn(
              controlBandButton,
              'w-auto gap-1 rounded-r-none px-2 text-xs font-medium',
              translation.translateToolActive && 'bg-foreground/15 text-foreground',
              translation.failureMessage && !translation.running && 'text-destructive hover:bg-destructive/10 hover:text-destructive',
            )}
          >
            {translation.running ? (
              <Loader2 className="animate-spin" aria-hidden="true" />
            ) : (
              <Languages aria-hidden="true" />
            )}
            {translation.running ? (
              <span className="text-[11px] tabular-nums">{translation.percent}%</span>
            ) : (
              <span className="hidden text-xs [@container(min-width:30rem)]:inline">{t('Translate')}</span>
            )}
            {translation.failureMessage && !translation.running && (
              <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
            )}
          </button>
        </Tooltip>
        <MenuButton
          label={t('Translation menu')}
          menuLabel={t('Translation menu')}
          entries={translateEntries}
          align="end"
          disabled={!hasSelectedDocument}
          rootClassName="relative shrink-0"
          className={cn(controlBandButton, 'w-auto rounded-l-none px-1')}
        >
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </MenuButton>
      </div>

      <GlobalSearchButton open={searchOpen} onClick={onOpenSearch} />

      {!isMobile && (
        <MenuButton
          label={t('Font size')}
          menuLabel={t('Font size')}
          hint={`${readingFontSize}px`}
          entries={fontMenuEntries}
          header={
            <p className="px-3 pb-1 pt-2 text-xs text-muted-foreground">
              {t('Font size {{size}}px', { size: readingFontSize })}
            </p>
          }
          rootClassName="relative shrink-0"
          className={cn(controlBandButton, 'aria-expanded:bg-foreground/15 aria-expanded:text-foreground')}
        >
          <Type aria-hidden="true" />
        </MenuButton>
      )}

      {!isMobile && (
        <Tooltip>
          <button
            type="button"
            onClick={onOpenDownload}
            disabled={downloadDisabled}
            aria-label={t('Download paper')}
            className={controlBandButton}
          >
            <Download aria-hidden="true" />
          </button>
        </Tooltip>
      )}

      <OverflowMenu
        label={t('More actions')}
        menuLabel={t('Paper Reader')}
        items={moreEntries}
      />

      {isMobile && (
        <Tooltip>
          <button
            type="button"
            onClick={onOpenChat}
            aria-label={t('Open Chat')}
            className={controlBandButton}
          >
            <MessageCircle aria-hidden="true" />
          </button>
        </Tooltip>
      )}

      {infoOpen && paperInfo && <PaperInfoDialog info={paperInfo} onClose={() => setInfoOpen(false)} />}
    </div>
  )
}
