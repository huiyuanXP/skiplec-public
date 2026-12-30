import type { ChatAgentStep } from '../../services/api'

/** Adds a step, or replaces the step with the same id (a tool call goes running → done). */
export function upsertStep(steps: ReadonlyArray<ChatAgentStep>, step: ChatAgentStep): ReadonlyArray<ChatAgentStep> {
  const index = steps.findIndex((existing) => existing.id === step.id)
  return index < 0 ? [...steps, step] : steps.map((existing, i) => (i === index ? step : existing))
}
