import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { apiService } from '../../services/api'
import type { ChatCustomInstructionResponse } from '../../services/api'
import { cn } from '@/lib/utils'
import { controlButton, controlField, controlPrimaryButton, controlQuietButton } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'

/** The character count appears once a draft passes this share of the limit. */
const COUNT_VISIBLE_RATIO = 0.8

export function ChatInstructionSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const [chatInstruction, setChatInstruction] = useState<ChatCustomInstructionResponse | null>(null)
  const [chatInstructionDraft, setChatInstructionDraft] = useState('')
  const [isLoadingChatInstruction, setIsLoadingChatInstruction] = useState(false)
  const [chatInstructionLoadFailed, setChatInstructionLoadFailed] = useState(false)
  const [chatInstructionLoadNonce, setChatInstructionLoadNonce] = useState(0)
  const [isSavingChatInstruction, setIsSavingChatInstruction] = useState(false)
  const [isResettingChatInstruction, setIsResettingChatInstruction] = useState(false)
  const [chatInstructionStatus, setChatInstructionStatus] = useState<{
    type: 'success' | 'error'
    message: string
  } | null>(null)
  const requestedRef = useRef(false)
  const unmountedRef = useRef(false)

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
    }
  }, [])

  useEffect(() => {
    if (!active || requestedRef.current || typeof apiService.getChatInstruction !== 'function') return
    requestedRef.current = true
    setIsLoadingChatInstruction(true)
    setChatInstructionLoadFailed(false)
    setChatInstructionStatus(null)
    void apiService
      .getChatInstruction()
      .then((response) => {
        if (unmountedRef.current) return
        setChatInstruction(response)
        setChatInstructionDraft(response.instruction)
      })
      .catch(() => {
        if (unmountedRef.current) return
        setChatInstructionLoadFailed(true)
      })
      .finally(() => {
        if (!unmountedRef.current) setIsLoadingChatInstruction(false)
      })
  }, [active, chatInstructionLoadNonce])

  async function handleSaveChatInstruction(): Promise<void> {
    const instruction = chatInstructionDraft.trim()
    if (!chatInstruction || !instruction || chatInstructionDraft.length > chatInstruction.max_length) return
    setChatInstructionStatus(null)
    setIsSavingChatInstruction(true)
    try {
      const response = await apiService.saveChatInstruction(instruction)
      setChatInstruction(response)
      setChatInstructionDraft(response.instruction)
      setChatInstructionStatus({ type: 'success', message: t('Chat instruction saved.') })
    } catch {
      setChatInstructionStatus({ type: 'error', message: t('Could not save chat instruction.') })
    } finally {
      setIsSavingChatInstruction(false)
    }
  }

  if (!active) return null

  async function handleResetChatInstruction(): Promise<void> {
    if (!chatInstruction) return
    setChatInstructionStatus(null)
    setIsResettingChatInstruction(true)
    try {
      const response = await apiService.resetChatInstruction()
      const reset = {
        ...response,
        instruction: response.instruction || response.default_instruction,
        is_custom: false,
      }
      setChatInstruction(reset)
      setChatInstructionDraft(reset.instruction)
      setChatInstructionStatus({ type: 'success', message: t('Chat instruction reset to default.') })
    } catch {
      setChatInstructionStatus({ type: 'error', message: t('Could not reset chat instruction.') })
    } finally {
      setIsResettingChatInstruction(false)
    }
  }

  const draftLength = chatInstructionDraft.length
  const overLimit = chatInstruction !== null && draftLength > chatInstruction.max_length
  const unchanged = chatInstructionDraft.trim() === chatInstruction?.instruction.trim()
  const busy = isSavingChatInstruction || isResettingChatInstruction

  return (
    <PageSection
      title={t('Chat instruction')}
      note={t('Used for every new chat, except conversations with their own instructions.')}
    >
      {chatInstruction && !unchanged && <SectionNotice kind="unsaved" />}
      {(overLimit || chatInstructionLoadFailed || chatInstructionStatus?.type === 'error') && <SectionNotice kind="failed" />}
      {isLoadingChatInstruction || (!chatInstruction && !chatInstructionLoadFailed) ? (
        <p className="text-sm text-muted-foreground">{t('Loading...')}</p>
      ) : chatInstructionLoadFailed ? (
        <div className="flex flex-wrap items-center gap-row">
          <p role="alert" className="text-sm text-destructive">
            {t('Could not load chat instruction.')}
          </p>
          <button
            type="button"
            onClick={() => {
              requestedRef.current = false
              setChatInstructionLoadNonce((nonce) => nonce + 1)
            }}
            className={controlButton}
          >
            {t('Retry')}
          </button>
        </div>
      ) : chatInstruction ? (
        <>
          <div className="grid gap-row">
            <textarea
              value={chatInstructionDraft}
              maxLength={chatInstruction.max_length}
              aria-label={t('Chat instruction')}
              aria-invalid={overLimit || undefined}
              onChange={(event) => {
                setChatInstructionDraft(event.target.value)
                setChatInstructionStatus(null)
              }}
              rows={6}
              disabled={busy}
              className={cn(controlField, 'py-2 leading-6')}
            />
            {draftLength > chatInstruction.max_length * COUNT_VISIBLE_RATIO && (
              <span className={cn('text-right text-xs', overLimit ? 'text-destructive' : 'text-muted-foreground')}>
                {`${draftLength}/${chatInstruction.max_length}`}
              </span>
            )}
            {overLimit && (
              <p role="alert" className="text-sm text-destructive">
                {t('Keep it within {{count}} characters.', { count: chatInstruction.max_length })}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-row">
              <button
                type="button"
                onClick={() => void handleSaveChatInstruction()}
                disabled={busy || unchanged || !chatInstructionDraft.trim() || overLimit}
                className={controlPrimaryButton}
              >
                {isSavingChatInstruction && <Loader2 className="animate-spin" aria-hidden="true" />}
                {t('Save')}
              </button>
              {chatInstructionStatus && (
                <span
                  role={chatInstructionStatus.type === 'success' ? 'status' : 'alert'}
                  className={cn(
                    'text-sm',
                    chatInstructionStatus.type === 'success' ? 'text-muted-foreground' : 'text-destructive',
                  )}
                >
                  {chatInstructionStatus.message}
                </span>
              )}
            </div>
          </div>
          {chatInstruction.is_custom && (
            <div className="grid justify-items-start gap-tight">
              <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                <span className="font-medium text-foreground">{t('Default instruction')}:</span>{' '}
                {chatInstruction.default_instruction}
              </p>
              <button
                type="button"
                onClick={() => void handleResetChatInstruction()}
                disabled={busy}
                className={cn(controlQuietButton, '-ml-2')}
              >
                {isResettingChatInstruction && <Loader2 className="animate-spin" aria-hidden="true" />}
                {t('Reset to default')}
              </button>
            </div>
          )}
        </>
      ) : null}
    </PageSection>
  )
}
