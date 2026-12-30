import { useTranslation } from 'react-i18next'
import { Download, FileText, MessageSquareText, Settings2 } from 'lucide-react'
import { PanelHeader } from '@/components/Workbench/PanelHeader'
import { OverflowMenu } from '@/components/ui/OverflowMenu'
import type { MenuEntry } from '@/components/ui/Menu'
import { ChatHistoryDropdown } from './ChatHistoryDropdown'
import type { ChatSessionSummary } from '../../types'

interface ChatHeaderProps {
  sessions: ReadonlyArray<ChatSessionSummary>
  activeSessionId: string | null
  onSelectSession: (id: string) => void
  onNewChat: () => void
  onRenameSession: (id: string, title: string) => void | Promise<void>
  onDeleteSession: (id: string) => void | Promise<void>
  onExportMarkdown?: () => void
  onSaveAsNote?: () => void
  /** Opens the conversation's custom instruction dialog. */
  onOpenInstructions?: () => void
  /** The open conversation carries its own instruction override. */
  hasCustomInstruction?: boolean
  /** Opens the suggested-question settings for this account. */
  onCustomizeSuggestedPrompts?: () => void
}

export function ChatHeader({
  sessions,
  activeSessionId,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onDeleteSession,
  onExportMarkdown,
  onSaveAsNote,
  onOpenInstructions,
  hasCustomInstruction = false,
  onCustomizeSuggestedPrompts,
}: ChatHeaderProps): JSX.Element {
  const { t } = useTranslation()
  const overflowItems: MenuEntry[] = [
    ...(onOpenInstructions
      ? [
          {
            id: 'instructions',
            label: t('Chat instructions'),
            icon: <MessageSquareText aria-hidden="true" />,
            checked: hasCustomInstruction,
            onSelect: onOpenInstructions,
          },
        ]
      : []),
    ...(onExportMarkdown
      ? [
          {
            id: 'export-markdown',
            label: t('Export Markdown'),
            icon: <Download aria-hidden="true" />,
            onSelect: onExportMarkdown,
          },
        ]
      : []),
    ...(onSaveAsNote
      ? [
          {
            id: 'save-as-note',
            label: t('Save as note'),
            icon: <FileText aria-hidden="true" />,
            onSelect: onSaveAsNote,
          },
        ]
      : []),
    ...(onCustomizeSuggestedPrompts
      ? [
          {
            id: 'customize-suggested-questions',
            label: t('Customize suggested questions'),
            icon: <Settings2 aria-hidden="true" />,
            onSelect: onCustomizeSuggestedPrompts,
          },
        ]
      : []),
  ]

  return (
    <PanelHeader data-chat-header="" className="justify-between gap-2 px-2">
      <ChatHistoryDropdown
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSelectSession={onSelectSession}
        onNewChat={onNewChat}
        onRenameSession={onRenameSession}
        onDeleteSession={onDeleteSession}
      />
      <OverflowMenu label={t('More actions')} menuLabel={t('Chat')} items={overflowItems} />
    </PanelHeader>
  )
}
