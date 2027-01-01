import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { accountSession } from '@/lib/accountSession'
import { explainError } from '@/lib/providerErrors'
import { apiService } from '@/services/api'
import { ApiError } from '@/services/api/client'
import type { KnowledgeSuggestion, SuggestionDecisionResult } from '@/services/api/knowledgeApi'
import { useTaskNotifications } from '../NotificationSystem'
import { controlPrimaryButton, controlQuietButton } from '../ui/controls'
import { Tooltip } from '../ui/Tooltip'

export function SuggestionActions({ suggestion, onChanged, dismiss }: {
  suggestion: KnowledgeSuggestion
  onChanged: (decision?: SuggestionDecisionResult) => void
  dismiss: () => void
}) {
  const { t } = useTranslation()
  const { notifySuccess, notifyError, notifyInfo } = useTaskNotifications()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const account = accountSession.getSnapshot()

  async function decide(decision: 'accept' | 'ignore' | 'restore') {
    if (account !== accountSession.getSnapshot()) return
    setBusy(true)
    setError(null)
    const undo = { label: t('Undo'), onClick: () => decide('restore') }
    try {
      const result = await apiService.decideKnowledgeSuggestion(suggestion.id, decision)
      if (account !== accountSession.getSnapshot()) return
      if (decision === 'ignore') {
        dismiss()
        notifySuccess(t('Ignored'), suggestion.term, true, undo)
      }
      onChanged(result)
    } catch (failure) {
      if (account !== accountSession.getSnapshot()) return
      if (failure instanceof ApiError && [404, 409].includes(failure.statusCode)) {
        if (decision !== 'restore') dismiss()
        notifyInfo(t('This suggestion was already handled elsewhere.'), suggestion.term)
        onChanged()
      } else if (decision === 'restore') {
        notifyError(t('Could not undo'), explainError(failure, t), false, undo)
      } else {
        setError(explainError(failure, t))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-tight">
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Tooltip>
          <button type="button" className={controlPrimaryButton} disabled={busy} onClick={() => void decide('accept')}>
            {t('Add to knowledge points')}
          </button>
        </Tooltip>
        <Tooltip>
          <button type="button" className={controlQuietButton} disabled={busy} onClick={() => void decide('ignore')}>
            {t('Ignore')}
          </button>
        </Tooltip>
      </div>
    </div>
  )
}
