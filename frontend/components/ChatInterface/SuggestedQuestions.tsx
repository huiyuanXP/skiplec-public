import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Settings, Settings2, X } from 'lucide-react'
import { controlBandButton, controlChip, focusRing, rowList } from '@/components/ui/controls'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { documentSections } from '@/lib/documentSections'
import { explainFailure } from '@/lib/providerErrors'
import { SUGGESTED_QUESTION_TEMPLATES, useSuggestedPrompts } from '../../hooks/useSuggestedPrompts'

interface SuggestedQuestionsProps {
  documentMarkdown?: string
  canSend: boolean
  onSend: (question: string) => void
  onOpenSettings: () => void
}

type SuggestedQuestionRow =
  | { kind: 'custom'; id: string; text: string }
  | { kind: 'auto'; id: string; text: string; before: string; after: string; section: string }

/** Empty-conversation suggestions: the reader's own questions first, then up to three from chapter headings. */
export function SuggestedQuestions({
  documentMarkdown,
  canSend,
  onSend,
  onOpenSettings,
}: SuggestedQuestionsProps): JSX.Element | null {
  const { t } = useTranslation()
  const { preferences, ready, saveState, saveError, savePreferences, retrySave } = useSuggestedPrompts()

  const rows = useMemo<SuggestedQuestionRow[]>(() => {
    const custom: SuggestedQuestionRow[] = preferences.prompts.map((prompt) => ({
      kind: 'custom',
      id: prompt.id,
      text: prompt.text,
    }))
    if (!preferences.fromChapters || !documentMarkdown) return custom
    const sections = documentSections(documentMarkdown).slice(0, SUGGESTED_QUESTION_TEMPLATES.length)
    const auto: SuggestedQuestionRow[] = sections.map((section, index) => {
      const [before, after] = t(SUGGESTED_QUESTION_TEMPLATES[index]).split('{{section}}')
      return { kind: 'auto', id: `auto-${index}`, text: before + section + after, before, after, section }
    })
    return [...custom, ...auto]
  }, [documentMarkdown, preferences.fromChapters, preferences.prompts, t])

  const failure = saveState === 'failed' && (
    <div
      role="alert"
      className="mt-1 flex flex-wrap items-center gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive ring-1 ring-inset ring-destructive/20"
    >
      <span className="min-w-0 flex-1">{explainFailure(t('Failed to save suggested questions.'), saveError, t)}</span>
      <button
        type="button"
        className={controlChip}
        onClick={() => {
          void retrySave().catch(() => undefined)
        }}
      >
        {t('Retry')}
      </button>
    </div>
  )
  if (!rows.length) return failure || null

  const actionClass = cn(controlBandButton, 'size-8 [@media(pointer:coarse)]:size-10')

  function toggleFromChapters(): void {
    if (!ready) return
    void savePreferences((current) => ({ fromChapters: !current.fromChapters })).catch(() => undefined)
  }

  const menuEntries: MenuEntry[] = [
    {
      id: 'from-chapters',
      label: t('Suggest from chapters'),
      checked: preferences.fromChapters,
      multiple: true,
      disabled: !ready,
      onSelect: toggleFromChapters,
    },
    {
      id: 'customize',
      label: t('Customize…'),
      icon: <Settings2 aria-hidden="true" />,
      onSelect: onOpenSettings,
    },
  ]

  return (
    <div data-testid="suggested-questions" className="flex max-h-[60%] min-h-0 flex-col px-4 pb-1">
      <div className="flex shrink-0 items-center text-xs text-muted-foreground">
        <span className="flex-1 pl-1">{t('Suggested questions')}</span>
        <MenuButton
          label={t('Suggested question settings')}
          menuLabel={t('Suggested question settings')}
          entries={menuEntries}
          className={actionClass}
        >
          <Settings className="size-3.5" aria-hidden="true" />
        </MenuButton>
        {rows.some((row) => row.kind === 'auto') && (
          <Tooltip>
            <button
              type="button"
              aria-label={t('Turn off automatic questions')}
              className={actionClass}
              disabled={!ready}
              onClick={toggleFromChapters}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      </div>
      {failure}
      <div role="group" aria-label={t('Suggested questions')} className={cn(rowList, 'min-h-0 overflow-y-auto')}>
        {rows.map((row) => (
          <Tooltip key={row.id}>
            <button
              type="button"
              aria-label={row.text}
              className={cn(
                'block w-full truncate rounded-md px-1 py-2 text-left text-sm text-foreground/80 [@media(pointer:coarse)]:py-3 hover:text-foreground disabled:opacity-50',
                focusRing,
              )}
              disabled={!canSend}
              onClick={() => onSend(row.text)}
            >
              {row.kind === 'custom' ? (
                <span {...contentLabel(row.text)} className="block truncate">
                  {row.text}
                </span>
              ) : (
                <span className="block truncate">
                  {row.before}
                  <span {...contentLabel(row.section)}>{row.section}</span>
                  {row.after}
                </span>
              )}
            </button>
          </Tooltip>
        ))}
      </div>
    </div>
  )
}
