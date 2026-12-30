import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { controlButton } from '@/components/ui/controls'
import { useTranslation } from 'react-i18next'
import { VibeStudyPanel } from './VibeStudyPanel'
import { StudyAnchors } from '../../pages/HtmlNotes/StudyAnchors'
import { endpointIssue } from '../../lib/endpointState'
import { useEndpointConfig } from '../../contexts/EndpointConfigContext'
import { usePurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { useTrashUndo } from '../../hooks/useTrashUndo'
import type { DecorationOwner, TermActionOwner } from '../../platform/slots'
import type { VibeBranchNode } from '../../services/api/vibeStudyApi'
import type { VibeInjection } from './vibeStore'
import { VibeRuntimeContext } from './vibeRuntime'

export function StudyDecoration(props: DecorationOwner & VibeInjection) {
  const state = props.useVibe((value) => value)
  const roots = state.roots
  if (!roots || roots.taskId !== props.taskId || roots.nodes.length === 0) return null
  const onOpen = (id: string) => {
    props.openPanel('vibe')
    props.setUrlNode('note.' + id, 'vibe')
  }
  if (props.surface === 'html') {
    return (
      <StudyAnchors
        iframeRef={props.iframeRef as RefObject<HTMLIFrameElement>}
        roots={roots.nodes}
        onOpen={onOpen}
      />
    )
  }
  return (
    <StudyAnchors
      scrollerRef={props.scrollerRef as RefObject<HTMLElement>}
      rootRef={props.surface === 'read' ? (props.rootRef as RefObject<HTMLElement>) : undefined}
      roots={roots.nodes}
      onOpen={onOpen}
    />
  )
}

function StudyActionButton({ selfTest, ...props }: TermActionOwner & VibeInjection & { selfTest: boolean }) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      className={controlButton}
      disabled={props.taskId === null}
      onClick={() => {
        props.vibeActions.openDeepLearn(props.pointId, props.term, selfTest, props.taskId ?? undefined)
        props.openPanel('vibe')
        props.setUrlNode(undefined, 'vibe')
        props.close()
      }}
    >
      {selfTest ? t('Self-test') : t('Vibe Study')}
    </button>
  )
}

export function DeepLearnAction(props: TermActionOwner & VibeInjection) {
  return <StudyActionButton {...props} selfTest={false} />
}

export function SelfTestAction(props: TermActionOwner & VibeInjection) {
  return <StudyActionButton {...props} selfTest={true} />
}

export function VibePanel(props: PropsRuntime<'workbench.panel'> & VibeInjection) {
  const { t } = useTranslation()
  const state = props.useVibe((value) => value)
  const { isPanelVisible, setUrlNode, urlPanel, urlNode, requestNoteSearch, trashRestored } = props
  const endpointConfig = useEndpointConfig()
  const { endpointId, config, chatModels, endpoints } = endpointConfig
  const fallbackModel = config?.selectedModels?.[0] ?? ''
  const fallbackEndpoint = chatModels?.find((model) => model.id === fallbackModel)?.endpoint_id ?? endpointId ?? ''
  const { model, provider: vibeProvider, select, selectAuto } = usePurposeModelSelection('vibe_study', {
    fallbackModel,
    fallbackProvider: fallbackEndpoint,
  })
  const notifyTrash = useTrashUndo(() => props.vibeActions.bumpRevision())
  const { taskId, content, resourceScope } = props.note
  const noteMarkdown =
    content && content.task_id === taskId && resourceScope?.task_id === taskId ? content.content : undefined

  const { vibeActions } = props
  const previousTaskRef = useRef<string | null>(null)
  const requestedTask = state.deepLearn?.taskId ?? state.studySelection?.taskId
  useEffect(() => {
    if (taskId === null) return
    const target = requestedTask ?? previousTaskRef.current
    if (target && target !== taskId) vibeActions.clearRequests()
    previousTaskRef.current = taskId
  }, [taskId, requestedTask, vibeActions])

  const onNoteBranches = useCallback(
    (id: string, nodes: VibeBranchNode[]) => vibeActions.setRoots(id, nodes),
    [vibeActions],
  )

  const visible = props.isMobile ? props.mobilePanel === 'vibe' : isPanelVisible('vibe')
  const wasVisible = useRef(visible)
  const [reopens, setReopens] = useState(0)
  useEffect(() => {
    if (visible && !wasVisible.current) setReopens((count) => count + 1)
    wasVisible.current = visible
  }, [visible])

  const selectNode = useCallback(
    (id?: string) => {
      if (props.isMobile ? props.mobilePanel === 'vibe' : isPanelVisible('vibe')) setUrlNode(id, 'vibe')
    },
    [props.isMobile, props.mobilePanel, isPanelVisible, setUrlNode],
  )

  return (
    <VibeRuntimeContext.Provider value={props.vibeRuntime}>
      <VibeStudyPanel
        key={state.epoch}
        scope={resourceScope ?? null}
        noteTitle={props.note.title}
        noteMarkdown={noteMarkdown}
        model={model}
        modelUnavailable={!!endpointIssue(endpointConfig, vibeProvider)}
        provider={vibeProvider}
        driver={endpoints?.find((item) => item.endpoint_id === vibeProvider)?.driver}
        selectedProvider={vibeProvider}
        onModelSelect={select}
        onModelSelectAuto={selectAuto}
        onRequestHandled={vibeActions.clearRequests}
        deepLearn={state.deepLearn}
        studySelection={state.studySelection}
        activeNodeId={urlPanel === 'vibe' ? urlNode : undefined}
        studyRevision={state.revision + trashRestored}
        readAttempt={reopens + props.readRetries}
        onNoteBranches={onNoteBranches}
        onTrashed={(id) =>
          notifyTrash('study_branch', id, t('Branch moved to Trash. You can restore it for 7 days.'))
        }
        onSelectNode={selectNode}
        onRevealPassage={(query, start) => requestNoteSearch(query, start)}
      />
    </VibeRuntimeContext.Provider>
  )
}
