import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { GenerationModelSelection } from '../services/api'
import { useModelCatalog } from '../contexts/ModelCatalogContext'
import { useOptionalModelDefaults } from '../contexts/ModelDefaultsContext'
import { findModel, findSource } from '../lib/modelCatalog'
import { isAgentSource, retainedInvalidatedDefault } from '../lib/endpointState'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import { settingsSectionUrl } from '../pages/Settings/settingsRouting'

interface KnowledgeSuggestionNoticeProps {
  /** The model and source that write the note; knowledge suggestions follow it when no separate default is saved. */
  writer: GenerationModelSelection | null
}

/** Says which model organizes knowledge suggestions after the note is written. */
export function KnowledgeSuggestionNotice({ writer }: KnowledgeSuggestionNoticeProps): ReactNode {
  const { t } = useTranslation()
  const { sources } = useModelCatalog()
  const modelDefaults = useOptionalModelDefaults()?.defaults ?? null
  const knowledgeDefault = modelDefaults?.knowledge_suggestion
  const retainedKnowledge = retainedInvalidatedDefault(knowledgeDefault)
  const savedKnowledge = retainedKnowledge ?? (
    knowledgeDefault && !knowledgeDefault.invalidated &&
      knowledgeDefault.source === 'saved' && knowledgeDefault.model
      ? knowledgeDefault
      : null
  )
  const selection: GenerationModelSelection | null = savedKnowledge
    ? { model: savedKnowledge.model, provider: savedKnowledge.endpoint_id }
    : writer
  if (!selection) return null

  const model = findModel(sources, selection.provider, selection.model)?.label ?? selection.model
  const source = findSource(sources, selection.provider)?.label ?? selection.provider
  const billing = t(isAgentSource(selection.provider) ? 'Uses login quota' : 'Billed by API usage')

  return (
    <p className="text-xs text-muted-foreground" data-testid="knowledge-suggestion-note">
      {IS_LOCAL_AUTH_MODE
        ? t(
            'After generation, knowledge suggestions are organized automatically with {{model}} ({{source}}, {{billing}}).',
            { model, source, billing },
          )
        : t(
            'After generation, knowledge suggestions are organized automatically with {{model}} ({{source}}).',
            { model, source },
          )}{' '}
      <a
        href={settingsSectionUrl('models', 'defaults')}
        target="_blank"
        rel="noopener noreferrer"
        className="underline decoration-foreground/20 underline-offset-2 hover:text-foreground"
      >
        {t('Change')}
      </a>
    </p>
  )
}
