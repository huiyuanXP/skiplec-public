import type { HostObservable, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import { newNodeId } from '../../../agents/vibeStudy/format.ts'
import type { VibeBranchNode } from '../../services/api/vibeStudyApi'
import type { StudyPassage } from '../../pages/HtmlNotes/renderedText'
import type { DeepLearnRequest } from './VibeStudyPanel'
import type { StudyRequest } from './DeepDiveView'
import type { VibeRuntime } from './vibeRuntime'

export interface VibeState {
  deepLearn: DeepLearnRequest | null
  studySelection: StudyRequest | null
  roots: { taskId: string; nodes: VibeBranchNode[] } | undefined
  revision: number
  /** Changes with the account, so a mounted panel starts over. */
  epoch: number
}

const EMPTY_STATE: VibeState = { deepLearn: null, studySelection: null, roots: undefined, revision: 0, epoch: 0 }

export function createVibeStore() {
  let snapshot: VibeState = EMPTY_STATE
  const listeners = new Set<() => void>()
  let deepLearnSeq = 0
  const publish = (next: VibeState) => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  const source: HostObservable<VibeState> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  const actions = {
    openDeepLearn(pointId: string, term: string, test?: boolean, taskId?: string) {
      deepLearnSeq += 1
      publish({
        ...snapshot,
        studySelection: null,
        deepLearn: { taskId, pointId, term, test, requestId: deepLearnSeq },
      })
    },
    openSelection(passage: StudyPassage, taskId: string) {
      publish({
        ...snapshot,
        deepLearn: null,
        studySelection: { ...passage, taskId, id: newNodeId(), source: passage.source ?? 'note' },
      })
    },
    setRoots(taskId: string, nodes: VibeBranchNode[]) {
      if (snapshot.roots?.taskId === taskId && snapshot.roots.nodes === nodes) return
      publish({ ...snapshot, roots: { taskId, nodes } })
    },
    bumpRevision() {
      publish({ ...snapshot, revision: snapshot.revision + 1 })
    },
    clearRequests() {
      if (snapshot.deepLearn === null && snapshot.studySelection === null) return
      publish({ ...snapshot, deepLearn: null, studySelection: null })
    },
    /** Forgets everything the previous account put here. */
    reset() {
      publish({ ...EMPTY_STATE, epoch: snapshot.epoch + 1 })
    },
  }
  return { source, actions }
}

export interface VibeInjection {
  useVibe: SnapshotSelectorHook<VibeState>
  vibeActions: ReturnType<typeof createVibeStore>['actions']
  vibeRuntime: VibeRuntime
}
