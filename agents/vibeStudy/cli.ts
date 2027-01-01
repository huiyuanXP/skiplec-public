import { MAX_STEPS, clipAnswer, parseBranch, parseExplanation, storableDiagram, toExplanationBody } from './format.ts'
import { detectNoteLanguage, detectQuestionLanguage } from './language.ts'
import {
  buildBranchSystemPrompt,
  buildBranchUserPrompt,
  buildExplainRewriteUserPrompt,
  buildExplainSystemPrompt,
  buildExplainUserPrompt,
  type BranchRequest,
  type ExplainNote,
} from './prompt.ts'

type Input =
  | { op: 'explain_prompt'; guidance: string; note: ExplainNote }
  | { op: 'rewrite_prompt'; previous: string; steps: number; note: ExplainNote }
  | { op: 'branch_prompt'; guidance: string; note_text: string; request: BranchRequest }
  | { op: 'explanation'; text: string; truncated: boolean; model: string }
  | { op: 'branch'; text: string; truncated: boolean }

function validNote(note: ExplainNote): boolean {
  return (
    typeof note?.text === 'string' &&
    typeof note.complete === 'boolean' &&
    (note.next_offset === null || Number.isInteger(note.next_offset))
  )
}

function validRequest(request: BranchRequest): boolean {
  return (
    typeof request?.term === 'string' &&
    typeof request.anchor === 'string' &&
    Array.isArray(request.thread) &&
    request.thread.every((turn) => typeof turn?.anchor === 'string' && typeof turn.answer === 'string') &&
    [request.question, request.source, request.reference].every((value) => value == null || typeof value === 'string')
  )
}

function run(input: Input) {
  switch (input.op) {
    case 'explain_prompt':
      if (typeof input.guidance !== 'string' || !validNote(input.note)) break
      return {
        system: buildExplainSystemPrompt(input.guidance, detectNoteLanguage(input.note.text)),
        message: buildExplainUserPrompt(input.note),
      }
    case 'rewrite_prompt':
      if (typeof input.previous !== 'string' || !Number.isInteger(input.steps) || !validNote(input.note)) break
      return { message: buildExplainRewriteUserPrompt(input.previous, input.steps, input.note) }
    case 'branch_prompt': {
      const { guidance, note_text, request } = input
      if (typeof guidance !== 'string' || typeof note_text !== 'string' || !validRequest(request)) break
      const { question } = request
      const language = question ? detectQuestionLanguage(question) : detectNoteLanguage(note_text)
      return {
        system: buildBranchSystemPrompt(guidance, language, question ? 'question' : 'note'),
        message: buildBranchUserPrompt(request),
      }
    }
    case 'explanation': {
      const { text, truncated, model } = input
      if (typeof text !== 'string' || typeof truncated !== 'boolean' || typeof model !== 'string') break
      const draft = parseExplanation(text)
      // The storage conversion clips steps, so the caller needs the count first to request a rewrite.
      if (draft.steps.length > MAX_STEPS) return { too_many_steps: draft.steps.length }
      const body = toExplanationBody(draft, model, { truncated })
      return body ? { body } : { failure: truncated ? 'truncated' : 'format' }
    }
    case 'branch': {
      const { text, truncated } = input
      if (typeof text !== 'string' || typeof truncated !== 'boolean') break
      const { answer, diagram } = parseBranch(text, { truncated })
      if (!answer) return { failure: truncated ? 'truncated' : 'format' }
      return {
        body: {
          answer: clipAnswer(answer),
          diagram: storableDiagram(diagram),
          ...(truncated ? { output_truncated: true } : {}),
        },
      }
    }
    default:
      throw new Error('Unknown Vibe Study operation')
  }
  throw new Error(`Invalid input for ${input.op}`)
}

try {
  let raw = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) raw += chunk
  process.stdout.write(JSON.stringify(run(JSON.parse(raw))))
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
  process.exitCode = 1
}
