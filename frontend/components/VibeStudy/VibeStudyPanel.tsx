import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { GitBranch, Sparkles } from 'lucide-react'
import { EmptyState } from '@/components/ui/EmptyState'
import { Tooltip } from '@/components/ui/Tooltip'
import { OverflowMenu } from '@/components/ui/OverflowMenu'
import { measuredCollapseMeasureClass, useMeasuredCollapse } from '@/hooks/useMeasuredCollapse'
import { cn } from '@/lib/utils'
import { controlBandButton, controlSegmentButton } from '@/components/ui/controls'
import { PanelHeader } from '@/components/Workbench/PanelHeader'
import type { BranchAnchor, VibeRunContext } from './vibeAgents'
import type { ChatResourceScope } from '../../services/api'
import type { VibeBranchNode } from '../../services/api/vibeStudyApi'
import type { PurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { newNodeId } from '../../../agents/vibeStudy/format.ts'
import { DeepDiveView, type StudyRequest } from './DeepDiveView'
import type { StudyTarget } from './useStudyTree'
import { ExplainView } from './ExplainView'
import { DefaultModelNotice } from '../DefaultModelNotice'
import { ThinkingSelector } from '../ThinkingSelector'
import { UserModelSelector } from '../UserModelSelector'
import { noteScoped } from './vibeSessions'
import { useObservable, useVibeRuntime } from './vibeRuntime'
import { contentLabel } from '@/lib/contentLabel'

export interface DeepLearnRequest {
  pointId: string
  term: string
  taskId?: string
  requestId: number
  test?: boolean
}

interface VibeStudyPanelProps {
  scope: ChatResourceScope | null
  noteTitle: string
  noteMarkdown?: string
  /** The chosen model source, model and thinking effort. */
  selection: PurposeModelSelection
  /** Why the selected model cannot serve Vibe Study; null when it can. */
  unavailableReason?: string | null
  deepLearn: DeepLearnRequest | null
  studySelection?: StudyRequest | null
  onRequestHandled?: () => void
  onRevealPassage?: (text: string, start?: number) => void
  activeNodeId?: string
  studyRevision?: number
  readAttempt?: number
  onNoteBranches?: (taskId: string, nodes: VibeBranchNode[]) => void
  onTrashed?: (id: string) => void
  onSelectNode?: (id?: string) => void
}

function destination(value?: string) {
  const match = /^(note|point\.([a-f0-9-]{36}))\.([a-z0-9]{6,32})$/.exec(value ?? '')
  return match ? { pointId: match[2], id: match[3] } : null
}

export function VibeStudyPanel(props: VibeStudyPanelProps): JSX.Element {
  const { t } = useTranslation()
  const { sync } = useVibeRuntime()
  useLayoutEffect(sync, [sync, props.scope?.task_id])
  if (!props.scope)
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-4">
        <EmptyState title={t('Vibe Study')}>{t('Open a note to study it here.')}</EmptyState>
      </div>
    )
  return <Workspace key={props.scope.task_id} {...props} scope={props.scope} />
}

function Workspace({
  scope,
  noteTitle,
  noteMarkdown,
  selection,
  unavailableReason = null,
  deepLearn,
  studySelection,
  onRequestHandled,
  onRevealPassage,
  activeNodeId,
  onSelectNode,
  onTrashed,
  studyRevision,
  readAttempt,
  onNoteBranches,
}: VibeStudyPanelProps & { scope: ChatResourceScope }) {
  const { t } = useTranslation()
  const { agents, documents } = useVibeRuntime()
  const { positions, unstarted, selfTests } = documents
  const [position] = useState(() => positions.get(scope.task_id))
  /** The concept the reader is put back on, until they ask for one themselves. */
  const restored = useRef(position?.point?.id)
  const [tab, showTab] = useState(position?.tab ?? 'explain')
  /** The tab last chosen. A branch view's effects can still run with the callbacks of the render before that choice. */
  const chosenTab = useRef(tab)
  const setTab = useCallback((next: typeof tab) => {
    chosenTab.current = next
    showTab(next)
  }, [])
  const [request, setRequest] = useState<StudyRequest | null>(null)
  const [point, setPoint] = useState<Omit<StudyTarget, 'taskId'> | null>(position?.point ?? null)
  const [noteOpened, setNoteOpened] = useState(position?.tab === 'note')
  useEffect(() => {
    positions.set(scope.task_id, {
      tab,
      point: point && { kind: 'point', id: point.id, title: point.title },
    })
  }, [positions, scope.task_id, tab, point])
  const pointTree = useObservable(useMemo(() => documents.tree('point', point?.id ?? ''), [documents, point?.id]))
  // A concept deleted while the panel was away gives way to the note's explanation.
  useEffect(() => {
    if (!pointTree.missing || !point || point.id !== restored.current) return
    unstarted.delete(noteScoped(scope.task_id, point.id))
    selfTests.delete(noteScoped(scope.task_id, point.id))
    setPoint(null)
    if (tab !== 'point') return
    setTab('explain')
    onSelectNode?.()
  }, [pointTree.missing, point, tab, onSelectNode, unstarted, selfTests, scope.task_id, setTab])
  // A self-test still waiting when the reader leaves opens later without taking the focus.
  useEffect(
    () => () => {
      for (const [key, test] of selfTests)
        if (key.startsWith(noteScoped(scope.task_id, ''))) selfTests.set(key, { ...test, focus: false })
    },
    [selfTests, scope.task_id],
  )
  const context = useMemo<VibeRunContext | null>(
    () =>
      selection.model && !unavailableReason
        ? {
            scope,
            model: selection.model,
            provider: selection.provider,
            thinking: selection.thinking,
          }
        : null,
    [scope, selection.model, selection.provider, selection.thinking, unavailableReason],
  )
  const contextRef = useRef(context)
  contextRef.current = context
  const selected = destination(activeNodeId)
  const headerCollapse = useMeasuredCollapse()
  const collapseMode = headerCollapse.mode
  const compactTabs = collapseMode !== 'full'
  const showTabs = collapseMode !== 'overflow'
  const tabClass = cn(controlBandButton, 'w-auto gap-1 px-2 text-xs font-medium')
  const tabIconClass = controlBandButton
  const modelSelector = (
    <UserModelSelector
      purpose="vibe_study"
      selectedModel={selection.model}
      selectedProvider={selection.provider}
      selectedThinking={selection.thinking}
      onModelSelect={(model, provider) => {
        selection.select(model, provider, selection.thinking)
        agents.chooseSource({ model, provider, thinking: selection.thinking })
      }}
      variant="composer"
    />
  )
  const effortSelector = (
    <ThinkingSelector
      model={selection.model}
      provider={selection.provider}
      value={selection.thinking}
      onChange={(thinking) => {
        selection.select(selection.model, selection.provider, thinking)
        agents.chooseSource({ model: selection.model, provider: selection.provider, thinking })
      }}
      disabled={!selection.model}
    />
  )
  const selectExplain = () => {
    setTab('explain')
    onSelectNode?.()
  }
  const selectDeepDive = () => {
    if (tab === 'explain') openNote()
  }

  useEffect(() => {
    const link = destination(activeNodeId)
    if (!link) return
    if (link.pointId) {
      setPoint((old) => (old?.id === link.pointId ? old : { kind: 'point', id: link.pointId, title: '' }))
      setTab('point')
    } else {
      setNoteOpened(true)
      setTab('note')
    }
  }, [activeNodeId, setTab])

  useEffect(() => {
    if (!deepLearn || (deepLearn.taskId && deepLearn.taskId !== scope.task_id)) return
    restored.current = undefined
    const key = noteScoped(scope.task_id, deepLearn.pointId)
    unstarted.set(key, contextRef.current)
    if (deepLearn.test) selfTests.set(key, { requestId: deepLearn.requestId, focus: true })
    else selfTests.delete(key)
    setPoint({ kind: 'point', id: deepLearn.pointId, title: deepLearn.term })
    setTab('point')
    onRequestHandled?.()
  }, [deepLearn, scope.task_id, unstarted, selfTests, onRequestHandled, setTab])

  useEffect(() => {
    if (!studySelection || studySelection.taskId !== scope.task_id) return
    setRequest(studySelection)
    setNoteOpened(true)
    setTab('note')
    onRequestHandled?.()
  }, [studySelection, scope.task_id, onRequestHandled, setTab])

  /** Shows the note's branches: with a draft on the anchor, or with the request to carry out at once. */
  const openNote = (anchor?: BranchAnchor, immediate = false, question?: string) => {
    const id = newNodeId()
    // The runtime holds the request, so it outlives this panel while the note's tree is still to be read.
    if (anchor && immediate) documents.ask(scope.task_id, { id, anchor, question, context })
    else if (anchor) setRequest({ ...anchor, id, taskId: scope.task_id })
    setNoteOpened(true)
    setTab('note')
    onSelectNode?.()
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <PanelHeader ref={headerCollapse.containerRef} data-testid="vibe-study-header" className="relative gap-1 px-2">
        {showTabs && (
          <div role="tablist" aria-label={t('Vibe Study')} className="flex items-center gap-0.5">
            {compactTabs ? (
              <>
                <Tooltip>
                  <button
                    type="button"
                    role="tab"
                    aria-label={t('Explain')}
                    aria-selected={tab === 'explain'}
                    className={tabIconClass}
                    onClick={selectExplain}
                  >
                    <Sparkles aria-hidden="true" />
                  </button>
                </Tooltip>
                <Tooltip>
                  <button
                    type="button"
                    role="tab"
                    aria-label={t('Deep dive')}
                    aria-selected={tab !== 'explain'}
                    className={tabIconClass}
                    onClick={selectDeepDive}
                  >
                    <GitBranch aria-hidden="true" />
                  </button>
                </Tooltip>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'explain'}
                  className={tabClass}
                  onClick={selectExplain}
                >
                  {t('Explain')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab !== 'explain'}
                  className={tabClass}
                  onClick={selectDeepDive}
                >
                  {t('Deep dive')}
                </button>
              </>
            )}
          </div>
        )}
        {collapseMode === 'overflow' && (
          <OverflowMenu
            label={t('More actions')}
            menuLabel={t('Vibe Study')}
            items={[
              {
                id: 'explain',
                label: t('Explain'),
                icon: <Sparkles aria-hidden="true" />,
                checked: tab === 'explain',
                onSelect: selectExplain,
              },
              {
                id: 'deep-dive',
                label: t('Deep dive'),
                icon: <GitBranch aria-hidden="true" />,
                checked: tab !== 'explain',
                onSelect: selectDeepDive,
              },
            ]}
          />
        )}
        <div
          ref={headerCollapse.fullMeasureRef}
          data-measure="full"
          aria-hidden="true"
          className={measuredCollapseMeasureClass}
        >
          <span className="flex items-center gap-0.5">
            <span className={tabClass}>{t('Explain')}</span>
            <span className={tabClass}>{t('Deep dive')}</span>
          </span>
        </div>
        <div
          ref={headerCollapse.iconsMeasureRef}
          data-measure="icons"
          aria-hidden="true"
          className={measuredCollapseMeasureClass}
        >
          <span className="flex items-center gap-0.5">
            <span className={tabIconClass}>
              <Sparkles aria-hidden="true" />
            </span>
            <span className={tabIconClass}>
              <GitBranch aria-hidden="true" />
            </span>
          </span>
        </div>
      </PanelHeader>
      <DefaultModelNotice model={selection.model} className="mx-2 mt-2" />
      <div
        role="tabpanel"
        hidden={tab !== 'explain'}
        className={tab === 'explain' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
      >
        <ExplainView
          taskId={scope.task_id}
          noteTitle={noteTitle}
          noteMarkdown={noteMarkdown}
          context={context}
          readAttempt={readAttempt}
          modelSlot={modelSelector}
          effortSlot={effortSelector}
          unavailableReason={unavailableReason}
          onOpen={openNote}
        />
      </div>
      <div
        role="tabpanel"
        hidden={tab === 'explain'}
        className={tab !== 'explain' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
      >
        {point && (
          <div className="flex shrink-0 gap-1 overflow-hidden border-b border-border p-1">
            <button
              type="button"
              className={controlSegmentButton}
              aria-pressed={tab === 'note'}
              onClick={() => openNote()}
            >
              {t('Note branches')}
            </button>
            <button
              type="button"
              className={controlSegmentButton}
              aria-pressed={tab === 'point'}
              onClick={() => {
                setTab('point')
                onSelectNode?.()
              }}
            >
              <span {...contentLabel(point.title)} className="max-w-28 truncate">
                {point.title || t('Knowledge point')}
              </span>
            </button>
          </div>
        )}
        {(noteOpened || onNoteBranches) && (
          <div hidden={tab !== 'note'} className={tab === 'note' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
            <DeepDiveView
              target={{ kind: 'note', id: scope.task_id, title: noteTitle, taskId: scope.task_id }}
              context={context}
              modelSlot={modelSelector}
              effortSlot={effortSelector}
              unavailableReason={unavailableReason}
              deferCards={!noteOpened}
              onNoteBranches={onNoteBranches}
              activeId={selected && !selected.pointId ? selected.id : undefined}
              studyRevision={studyRevision}
              readAttempt={readAttempt}
              onTrashed={onTrashed}
              onSelect={(id) => {
                if (chosenTab.current === 'note') onSelectNode?.(id ? 'note.' + id : undefined)
              }}
              onRevealPassage={onRevealPassage}
              request={request}
            />
          </div>
        )}
        {point && (
          <div hidden={tab !== 'point'} className={tab === 'point' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
            <DeepDiveView
              key={point.id}
              target={{ ...point, taskId: scope.task_id }}
              context={context}
              modelSlot={modelSelector}
              effortSlot={effortSelector}
              unavailableReason={unavailableReason}
              testRequest={selfTests.get(noteScoped(scope.task_id, point.id))?.requestId}
              activeId={selected?.pointId === point.id ? selected.id : undefined}
              studyRevision={studyRevision}
              readAttempt={readAttempt}
              onTrashed={onTrashed}
              onSelect={(id) => {
                if (chosenTab.current === 'point') onSelectNode?.(id ? 'point.' + point.id + '.' + id : undefined)
              }}
            />
          </div>
        )}
      </div>
    </div>
  )
}
