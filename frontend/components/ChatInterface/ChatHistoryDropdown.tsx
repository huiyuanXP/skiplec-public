import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Pencil, Plus, Search, Trash2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { controlQuietButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { captureError } from '../../lib/errors'
import { DeleteConfirmDialog } from '../DeleteConfirmDialog'
import type { ChatSessionSummary } from '../../types'
import { filterSessionsByTitle, groupSessionsByDay } from './chatHistoryGroups'
import { contentLabel } from '@/lib/contentLabel'

interface ChatHistoryDropdownProps {
  readonly sessions: ReadonlyArray<ChatSessionSummary>
  readonly activeSessionId: string | null
  readonly onSelectSession: (id: string) => void
  readonly onNewChat: () => void
  readonly onRenameSession: (id: string, title: string) => void | Promise<void>
  /** Called once the reader confirmed the deletion. */
  readonly onDeleteSession: (id: string) => void | Promise<void>
}

function formatRelativeTime(timestamp: number, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const diff = Date.now() - timestamp
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return t('Just now')
  if (minutes < 60) return t('{{count}} min ago', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('{{count}} hr ago', { count: hours })
  const days = Math.floor(hours / 24)
  return t('{{count}} day ago', { count: days })
}

export function ChatHistoryDropdown({
  sessions,
  activeSessionId,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onDeleteSession,
}: ChatHistoryDropdownProps): JSX.Element {
  const { t } = useTranslation()
  const [isOpen, setIsOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState('')
  const [sessionToDelete, setSessionToDelete] = useState<ChatSessionSummary | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [query, setQuery] = useState('')
  // Enter and blur both finish an edit; the ref lets whichever comes first win.
  const editingIdRef = useRef<string | null>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const activeSession = sessions.find((s) => s.id === activeSessionId)
  const displayTitle = activeSession?.title || t('New Chat')
  const groups = groupSessionsByDay(filterSessionsByTitle(sessions, query))

  useEffect(() => {
    if (!isOpen) return
    function handleClickOutside(event: MouseEvent): void {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isOpen])

  function startRename(session: ChatSessionSummary): void {
    editingIdRef.current = session.id
    setEditingId(session.id)
    setTitleDraft(session.title)
  }

  function finishRename(save: boolean): void {
    const id = editingIdRef.current
    if (!id) return
    editingIdRef.current = null
    setEditingId(null)
    const title = titleDraft.trim()
    const current = sessions.find((s) => s.id === id)
    if (!save || !title || !current || title === current.title) return
    void Promise.resolve(onRenameSession(id, title)).catch((error) => captureError(error, 'chat-rename'))
  }

  async function confirmDelete(): Promise<void> {
    if (!sessionToDelete) return
    setIsDeleting(true)
    try {
      await onDeleteSession(sessionToDelete.id)
    } catch (error) {
      captureError(error, 'chat-delete')
    } finally {
      setIsDeleting(false)
      setSessionToDelete(null)
    }
  }

  function selectSession(id: string): void {
    onSelectSession(id)
    setIsOpen(false)
  }

  function renderSession(session: ChatSessionSummary): JSX.Element {
    const editing = editingId === session.id
    const time = formatRelativeTime(session.updatedAt, t)
    return (
      <div
        key={session.id}
        className={cn(
          'group relative mx-1 flex items-center justify-between rounded-lg px-3 py-2 transition-colors',
          session.id === activeSessionId
            ? 'bg-foreground/10 text-foreground'
            : 'text-foreground hover:bg-foreground/[0.06]',
        )}
      >
        {editing ? (
          <div className="mr-2 min-w-0 flex-1">
            <input
              {...contentLabel(titleDraft)}
              autoFocus
              value={titleDraft}
              maxLength={256}
              aria-label={t('Chat title')}
              className="w-full rounded-md bg-background px-1.5 py-0.5 text-sm text-foreground ring-1 ring-inset ring-foreground/25 outline-none focus:ring-2 focus:ring-ring"
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => finishRename(true)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') finishRename(true)
                if (e.key === 'Escape') finishRename(false)
              }}
            />
            <div className="text-xs text-muted-foreground">{time}</div>
          </div>
        ) : (
          <button
            type="button"
            aria-current={session.id === activeSessionId ? 'true' : undefined}
            className="mr-2 min-w-0 flex-1 rounded-md text-left after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => selectSession(session.id)}
          >
            <span {...contentLabel(session.title)} className="block truncate text-sm">
              {session.title}
            </span>
            <span className="block text-xs text-muted-foreground">{time}</span>
          </button>
        )}
        <div className="relative z-10 flex shrink-0 items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
          <Tooltip>
            <button
              type="button"
              className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
              onClick={() => startRename(session)}
              aria-label={t('Rename chat')}
            >
              <Pencil className="size-3.5" aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip>
            <button
              type="button"
              className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
              onClick={() => {
                triggerRef.current?.focus()
                setSessionToDelete(session)
                setIsOpen(false)
              }}
              aria-label={t('Delete chat')}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </div>
    )
  }

  return (
    <div className="relative min-w-0 max-w-[200px]" ref={dropdownRef}>
      <button
        ref={triggerRef}
        type="button"
        className={cn(controlQuietButton, 'max-w-full justify-between')}
        aria-expanded={isOpen}
        onClick={() => {
          setIsOpen((prev) => !prev)
          setQuery('')
        }}
      >
        <span {...contentLabel(activeSession?.title)} className="truncate font-serif">
          {displayTitle}
        </span>
        <ChevronDown className="text-muted-foreground" />
      </button>

      {isOpen && (
        <div className="absolute left-0 top-full z-50 mt-1 w-64 rounded-lg bg-popover text-popover-foreground shadow-lg ring-1 ring-border">
          <div className="border-b border-border p-2">
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-foreground transition-colors hover:bg-foreground/[0.06]"
              onClick={() => {
                onNewChat()
                setIsOpen(false)
              }}
            >
              <Plus className="size-4" />
              {t('New Chat')}
            </button>
          </div>

          {sessions.length > 0 && (
            <div className="relative border-b border-border p-2">
              <Search className="pointer-events-none absolute left-4 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('Search chats')}
                aria-label={t('Search chats')}
                className="w-full rounded-lg bg-background py-1.5 pl-8 pr-2 text-sm text-foreground ring-1 ring-inset ring-foreground/15 outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-ring"
              />
            </div>
          )}

          <div className="max-h-60 overflow-y-auto py-1">
            {sessions.length === 0 ? (
              <div className="px-4 py-3 text-center text-sm text-muted-foreground">{t('No chat history')}</div>
            ) : groups.length === 0 ? (
              <div className="px-4 py-3 text-center text-sm text-muted-foreground">{t('No matching chats')}</div>
            ) : (
              groups.map((group) => (
                <div key={group.label}>
                  <div className="px-4 pb-1 pt-2 text-[11px] font-medium text-muted-foreground">{t(group.label)}</div>
                  {group.sessions.map(renderSession)}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      <DeleteConfirmDialog
        isOpen={sessionToDelete !== null}
        noteTitle={sessionToDelete?.title ?? ''}
        isDeleting={isDeleting}
        dialogTitle="Delete Chat"
        recovery="trash"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setSessionToDelete(null)}
      />
    </div>
  )
}
