export type TreeKind = 'note' | 'point'

export const explainSession = (taskId: string) => 'explain:' + taskId
export const treeSession = (kind: TreeKind, id: string) => 'tree:' + kind + ':' + id
/** A concept's tree is shared between notes; what a learner does with it belongs to one note. */
export const noteScoped = (taskId: string, id: string) => taskId + '/' + id
/** The box that retells a whole note; a card's box is scoped by the reply it retells. */
export const noteRetellId = (taskId: string) => noteScoped(taskId, 'note')
export const retellSession = (retellId: string) => 'retell:' + retellId

/** A prompt without a model only has the session to identify its note. Point trees are shared. */
export function taskFromSession(session: string) {
  if (session.startsWith(explainSession(''))) return session.slice(explainSession('').length)
  if (session.startsWith(treeSession('note', ''))) return session.slice(treeSession('note', '').length)
  if (session.startsWith(retellSession(''))) return session.slice(retellSession('').length, session.lastIndexOf('/'))
  return ''
}
