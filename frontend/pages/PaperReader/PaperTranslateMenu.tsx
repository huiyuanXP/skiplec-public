import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  Cpu,
  Eye,
  EyeOff,
  Languages,
  Loader2,
  MousePointer2,
  RefreshCw,
  Settings,
  Trash2,
  X,
} from 'lucide-react'
import type { MenuEntry, MenuSubmenu } from '@/components/ui/Menu'
import { IS_LOCAL_AUTH_MODE } from '@/contexts/AuthContext'
import { useWorkspaceNavigation } from '@/contexts/WorkspaceExitContext'
import { useModelPicker } from '@/hooks/useModelPicker'
import { settingsSectionUrl } from '@/pages/Settings/settingsRouting'

export interface PaperTranslation {
  model: string
  provider: string
  onSelectModel: (modelId: string, provider: string) => void
  translateToolActive: boolean
  translateToolAvailable: boolean
  translateToolDisabled: boolean
  onToggleTranslateTool: () => void
  showFullTextCommand: boolean
  canStartTranslation: boolean
  running: boolean
  canStop: boolean
  complete: boolean
  partial: boolean
  translatedCount: number
  totalCount: number
  percent: number
  hasSavedTranslations: boolean
  translationsVisible: boolean
  onStartTranslation: () => void
  onStopTranslation: () => void
  onRetryTranslation: () => void
  onToggleTranslations: () => void
  onDeleteTranslation: () => void
  deleteDisabled: boolean
  onOpenSettings: () => void
  failureMessage: string | null
  retryDisabled: boolean
}

export function usePaperTranslateMenu(translation: PaperTranslation): MenuEntry[] {
  const { t } = useTranslation()
  const { navigate } = useWorkspaceNavigation()
  const picker = useModelPicker({
    purpose: 'translation',
    selectedModel: translation.model,
    selectedProvider: translation.provider,
  })
  const progressLabel = `${translation.translatedCount}/${translation.totalCount}`
  const VisibilityIcon = translation.translationsVisible ? EyeOff : Eye
  const modelEntries: MenuEntry[] = []
  // A source that offers no model and explains nothing adds an empty heading to the menu.
  const listedGroups = picker.groups.filter((group) => group.models.length > 0 || group.reason !== null)

  if (picker.defaultInvalidatedNotice) {
    modelEntries.push({
      id: 'translation-default-invalidated',
      label: picker.defaultInvalidatedNotice,
      icon: <AlertCircle aria-hidden="true" />,
      disabled: true,
      onSelect: () => undefined,
    })
  }
  if (picker.unavailableNotice) {
    modelEntries.push({
      id: 'translation-model-unavailable',
      label: picker.unavailableNotice,
      icon: <AlertCircle aria-hidden="true" />,
      disabled: true,
      danger: true,
      onSelect: () => undefined,
    })
  }
  if (picker.status === 'loading') {
    modelEntries.push({
      id: 'translation-model-loading',
      label: t('Loading...'),
      disabled: true,
      onSelect: () => undefined,
    })
  } else if (picker.loadProblem) {
    modelEntries.push({
      id: 'translation-model-load-error',
      label: picker.loadProblem,
      icon: <AlertCircle aria-hidden="true" />,
      disabled: true,
      danger: true,
      onSelect: () => undefined,
    })
    modelEntries.push({
      id: 'translation-model-retry',
      label: t('Retry'),
      icon: <RefreshCw aria-hidden="true" />,
      onSelect: picker.retry,
    })
  } else if (listedGroups.length === 0) {
    modelEntries.push({
      id: 'translation-model-empty',
      label: picker.emptyLabel(),
      disabled: true,
      onSelect: () => undefined,
    })
    if (IS_LOCAL_AUTH_MODE) {
      modelEntries.push({
        id: 'translation-model-settings',
        label: t('Open model settings'),
        icon: <Settings aria-hidden="true" />,
        onSelect: () => navigate(settingsSectionUrl('models')),
      })
    }
  } else {
    for (const group of listedGroups) {
      const groupTitle = [
        group.label,
        group.isDefaultEndpoint ? t('Default') : undefined,
        group.billing === 'api'
          ? t('Billed by API usage')
          : group.billing === 'login'
            ? t('Uses login quota')
            : undefined,
      ]
        .filter(Boolean)
        .join(' · ')
      modelEntries.push({
        kind: 'heading',
        id: `translation-source:${group.source}`,
        label: groupTitle,
      })
      if (group.reason) {
        // A heading wraps, so a long reason keeps its start command readable.
        modelEntries.push({
          kind: 'heading',
          id: `translation-source-reason:${group.source}`,
          label: group.reason,
        })
      }
      if (group.retryable) {
        modelEntries.push({
          id: `translation-source-retry:${group.source}`,
          label: t('Check again'),
          icon: <RefreshCw aria-hidden="true" />,
          onSelect: picker.retry,
        })
      }
      for (const option of group.models) {
        const disabled = Boolean(group.reason || option.reason)
        const hint =
          option.reason && option.reason !== group.reason
            ? option.reason
            : option.isDefault
              ? t('Default')
              : undefined
        modelEntries.push({
          id: `translation-model:${option.source}:${option.id}`,
          label: option.label || option.id,
          ariaLabel: `${option.label || option.id} · ${group.label}`,
          userContent: true,
          icon: <Cpu aria-hidden="true" />,
          hint,
          checked: option.isSelected,
          disabled,
          onSelect: () => {
            if (!disabled) translation.onSelectModel(option.id, option.source)
          },
        })
      }
    }
  }
  if (picker.saving) {
    if (modelEntries.length > 0) modelEntries.push({ kind: 'separator', id: 'translation-model-save-separator' })
    modelEntries.push({
      id: 'translation-model-saving',
      label: t('Saving...'),
      icon: <Loader2 className="animate-spin" aria-hidden="true" />,
      disabled: true,
      onSelect: () => undefined,
    })
  } else if (picker.canSetDefault) {
    if (modelEntries.length > 0) modelEntries.push({ kind: 'separator', id: 'translation-model-save-separator' })
    modelEntries.push({
      id: 'translation-model-default',
      label: t('Set as default'),
      keepOpen: true,
      onSelect: () => {
        void picker.setDefault()
      },
    })
  }
  if (picker.saveError) {
    modelEntries.push({
      id: 'translation-model-save-error',
      label: picker.saveError,
      icon: <AlertCircle aria-hidden="true" />,
      disabled: true,
      danger: true,
      onSelect: () => undefined,
    })
  }
  const modelSubmenu: MenuSubmenu = {
    id: 'translation-model',
    kind: 'submenu',
    label: t('Translation model'),
    icon: <Cpu aria-hidden="true" />,
    hint: picker.label || undefined,
    entries: modelEntries,
  }

  const entries: MenuEntry[] = []
  if (translation.failureMessage) {
    entries.push({
      id: 'translation-failure',
      label: translation.failureMessage,
      icon: <AlertCircle aria-hidden="true" />,
      disabled: true,
      danger: true,
      onSelect: () => undefined,
    })
    entries.push({
      id: 'retry-translation',
      label: t('Retry'),
      icon: <RefreshCw aria-hidden="true" />,
      disabled: translation.retryDisabled,
      onSelect: translation.onRetryTranslation,
    })
    entries.push({ kind: 'separator', id: 'translation-failure-separator' })
  }

  entries.push({
    id: 'translate-on-click',
    label: t('Translate on click'),
    icon: <MousePointer2 aria-hidden="true" />,
    checked: translation.translateToolAvailable && translation.translateToolActive,
    multiple: true,
    disabled: translation.translateToolDisabled || !translation.translateToolAvailable,
    onSelect: translation.onToggleTranslateTool,
  })

  if (!translation.running && translation.showFullTextCommand && !translation.complete) {
    entries.push({
      id: 'full-text-translation',
      label: t(translation.partial ? 'Continue translation' : 'Full-text translation'),
      icon: <Languages aria-hidden="true" />,
      hint: progressLabel,
      disabled: !translation.canStartTranslation,
      onSelect: translation.onStartTranslation,
    })
  }
  if (translation.canStop) {
    entries.push({
      id: 'stop-translation',
      label: t('Stop translation'),
      icon: <X aria-hidden="true" />,
      hint: progressLabel,
      onSelect: translation.onStopTranslation,
    })
  }

  if (translation.hasSavedTranslations) {
    entries.push({
      id: 'toggle-translation',
      label: t(translation.translationsVisible ? 'Hide translation' : 'Show translation'),
      icon: <VisibilityIcon aria-hidden="true" />,
      onSelect: translation.onToggleTranslations,
    })
  }

  entries.push({ kind: 'separator', id: 'translation-options-separator' })
  entries.push(modelSubmenu)
  entries.push({
    id: 'translation-settings',
    label: t('Translation settings…'),
    icon: <Settings aria-hidden="true" />,
    onSelect: translation.onOpenSettings,
  })

  if (translation.hasSavedTranslations) {
    entries.push({ kind: 'separator', id: 'translation-delete-separator' })
    entries.push({
      id: 'delete-translation',
      label: t('Delete translation'),
      icon: <Trash2 aria-hidden="true" />,
      hint: t('Moves this translation to Trash for 7 days'),
      disabled: translation.deleteDisabled,
      danger: true,
      onSelect: translation.onDeleteTranslation,
    })
  }

  return entries
}
