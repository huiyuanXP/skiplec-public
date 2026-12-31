import { isProviderTurnLimitError } from '../../../agents/core/index.ts'
import type { ChatAgentStep, ChatResourceScope, EndpointConfig, ProviderName, StreamingMessage } from '../../services/api'
import type { VibeDiagram, VibeExplanationBody } from '../../services/api/vibeStudyApi'
import type { OutputPurpose } from '../outputLimits'
import { operations } from '../../services/api/operations'
import { chatToolNames } from '../chat/prompt'
import { THINKING_ONLY_MESSAGE, TURN_LIMIT_MESSAGE, runPiChatAgent } from '../chat/runChatAgent'
import { detectNoteLanguage, detectQuestionLanguage } from './language'
import {
  MAX_STEPS,
  clipAnswer,
  parseBranch,
  parseExplanation,
  storableDiagram,
  toExplanationBody,
  type BranchDraft,
  type ExplanationDraft,
} from './format'
import {
  buildBranchSystemPrompt,
  buildBranchUserPrompt,
  buildExplainRewriteUserPrompt,
  buildExplainSystemPrompt,
  buildExplainUserPrompt,
  type BranchRequest,
} from './prompt'

/**
 * Vibe Study's model runs. Each is one pi Agent run through the chat runtime
 * (`runPiChatAgent`): the same provider proxy (`/chat/pi`, which bills every model turn),
 * the same tools bound to the open note, the same context budget. The system prompt, the reply
 * format and the usage attribution differ.
 */

export interface VibeRunContext {
  /** The open note; every course-material tool is bound to it. */
  scope: ChatResourceScope
  model: string
  provider?: ProviderName
  driver?: EndpointConfig['driver']
  thinking?: string
}

export interface VibeRunHandlers<Draft> {
  /** The reply as far as it has streamed, parsed. */
  onDraft?: (draft: Draft) => void
  /** Tool calls the agent makes while it reads the materials. */
  onStep?: (step: ChatAgentStep) => void
}

type VibePurpose = Exclude<OutputPurpose, 'chat'>

export type VibeFailureCode = 'empty' | 'format' | 'truncated' | 'thinking' | 'turn-limit'

/** A model run failure whose message is also the translation key shown in the panel. */
export class VibeRunError extends Error {
  readonly code: VibeFailureCode

  constructor(code: VibeFailureCode, message: string) {
    super(message)
    this.name = 'VibeRunError'
    this.code = code
  }
}

const EMPTY_MESSAGES: Record<VibePurpose, string> = {
  explain: 'The model returned an empty explanation. Try again or pick another model.',
  branch: 'The model returned an empty answer. Try again or pick another model.',
}

const FORMAT_MESSAGES: Record<VibePurpose, string> = {
  explain: 'The explanation did not match the requested format. Try again or pick another model.',
  branch: 'The reply did not match the requested answer format. Try again or pick another model.',
}

const TRUNCATED_MESSAGES: Record<VibePurpose, string> = {
  explain: 'The explanation hit the output limit before a usable result was written. Retry or pick another model.',
  branch: 'The answer hit the output limit before a usable result was written. Retry or pick another model.',
}

export { THINKING_ONLY_MESSAGE }
export const VIBE_FAILURE_MESSAGES = {
  empty: EMPTY_MESSAGES,
  format: FORMAT_MESSAGES,
  truncated: TRUNCATED_MESSAGES,
  thinking: THINKING_ONLY_MESSAGE,
  turnLimit: TURN_LIMIT_MESSAGE,
} as const

interface TextRun {
  purpose: VibePurpose
  systemPrompt: string
  toolNames: string[]
  message: string
}

interface TextResult {
  text: string
  stopReason: StreamingMessage['stop_reason'] | null
  hasText: boolean
}

/** Runs the agent and returns the text of its last reply, reporting the text so far as it streams. */
async function runText(
  context: VibeRunContext,
  run: TextRun,
  onText: (text: string) => void,
  onStep: ((step: ChatAgentStep) => void) | undefined,
  signal: AbortSignal | undefined,
): Promise<TextResult> {
  let streamed = ''
  let final = ''
  let stopReason: StreamingMessage['stop_reason'] | null = null
  try {
    await runPiChatAgent(
      {
        message: run.message,
        model: context.model,
        provider: context.provider,
        driver: context.driver,
        resource_scope: context.scope,
        thinking: context.thinking,
      },
      (chunk: StreamingMessage) => {
        if (chunk.step) {
          // Narration before a tool call is not part of the reply format; the reply restarts after it.
          if (chunk.step.kind === 'note') streamed = ''
          onStep?.(chunk.step)
        }
        if (chunk.done) {
          final = chunk.final_content ?? streamed
          stopReason = chunk.stop_reason ?? null
          return
        }
        if (chunk.content) {
          streamed += chunk.content
          onText(streamed)
        }
      },
      signal,
      {
        purpose: 'vibe_study',
        plugin: 'vibe-study',
        outputPurpose: run.purpose,
        maxProviderTurns: 12,
        systemPrompt: run.systemPrompt,
        toolNames: run.toolNames,
      },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message === TURN_LIMIT_MESSAGE || isProviderTurnLimitError(message)) {
      throw new VibeRunError('turn-limit', TURN_LIMIT_MESSAGE)
    }
    throw error
  }
  return { text: final || streamed, stopReason, hasText: Boolean(final || streamed) }
}

function truncatedError(purpose: VibePurpose, hasText: boolean): VibeRunError {
  return hasText
    ? new VibeRunError('truncated', TRUNCATED_MESSAGES[purpose])
    : new VibeRunError('thinking', THINKING_ONLY_MESSAGE)
}

/**
 * Four full pages fit the 60000-character budget, so the server's Unicode code point offsets
 * also mark the continuation position for read_current_document. At about one token per CJK
 * character this leaves room for the prompt, tools and 32768 output tokens in a 128000-token window.
 */
export const EXPLAIN_NOTE_BATCH_CHARS = 15000
export const EXPLAIN_NOTE_INLINE_LIMIT = 60000

export interface ExplainNote {
  text: string
  complete: boolean
  nextOffset: number | null
  /** Digest of the note version on the first page read; later pages keep this digest. */
  sha256: string | null
}

interface NoteLanguageRead {
  language: 'zh' | 'en' | null
  sha256: string | null
}

/** The note body's language and digest, read from the same markdown context the agent tools use. */
async function noteLanguage(scope: ChatResourceScope, signal?: AbortSignal): Promise<NoteLanguageRead | null> {
  try {
    const details = await operations.call(
      'source.document_context',
      { resource_scope: scope, query: '', sources: ['markdown'], max_chars: 2000 },
      { signal },
    )
    return {
      language: detectNoteLanguage(details.content ?? ''),
      sha256: details.note_sha256 ?? null,
    }
  } catch {
    return null
  }
}

/**
 * Reads the note's markdown through the context tool, following next_offset up to the inline
 * limit, so the explain run starts with the whole note in its first message. Returns null when
 * the context cannot be loaded; the agent then reads through read_current_document.
 */
async function readExplainNote(scope: ChatResourceScope, signal?: AbortSignal): Promise<ExplainNote | null> {
  const parts: string[] = []
  let offset = 0
  let complete = false
  let nextOffset: number | null = null
  let sha256: string | null = null
  let firstPage = true
  try {
    for (;;) {
      const page = await operations.call(
        'source.document_context',
        { resource_scope: scope, query: '', sources: ['markdown'], max_chars: EXPLAIN_NOTE_BATCH_CHARS, offset },
        { signal },
      )
      if (firstPage) {
        // The server compares this digest with the note's current one, so a note edited
        // between pages keeps the earlier digest and is marked stale.
        sha256 = page.note_sha256 ?? null
        firstPage = false
      }
      const content = page.content ?? ''
      parts.push(content)
      const pageNext = page.next_offset ?? null
      if (!page.truncated || pageNext === null) {
        complete = true
        break
      }
      if (pageNext <= offset) {
        // A non-advancing next_offset leaves the note unread; the agent continues with the tool.
        nextOffset = offset + Math.max(Array.from(content).length, 1)
        break
      }
      if (pageNext >= EXPLAIN_NOTE_INLINE_LIMIT) {
        nextOffset = pageNext
        break
      }
      offset = pageNext
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
  return { text: parts.join(''), complete, nextOffset, sha256 }
}

/** Generates the visual explanation of the open note. Throws when the model returns nothing usable. */
export async function explainNote(
  context: VibeRunContext,
  handlers: VibeRunHandlers<ExplanationDraft> = {},
  signal?: AbortSignal,
): Promise<VibeExplanationBody> {
  const note = await readExplainNote(context.scope, signal)
  const fallback = note ? null : await noteLanguage(context.scope, signal)
  const language = note ? detectNoteLanguage(note.text) : (fallback?.language ?? null)
  const noteSha256 = note ? note.sha256 : (fallback?.sha256 ?? null)
  const systemPrompt = buildExplainSystemPrompt(context.scope, language)
  const toolNames = chatToolNames(context.scope)
  let result = await runText(
    context,
    { purpose: 'explain', systemPrompt, toolNames, message: buildExplainUserPrompt(note) },
    (streamed) => handlers.onDraft?.(parseExplanation(streamed)),
    handlers.onStep,
    signal,
  )
  let draft = parseExplanation(result.text)
  if (draft.steps.length > MAX_STEPS) {
    const previousText = result.text
    const stepCount = draft.steps.length
    result = await runText(
      context,
      {
        purpose: 'explain',
        systemPrompt,
        toolNames,
        message: buildExplainRewriteUserPrompt(previousText, stepCount, note),
      },
      (streamed) => handlers.onDraft?.(parseExplanation(streamed)),
      handlers.onStep,
      signal,
    )
    draft = parseExplanation(result.text)
    if (draft.steps.length > MAX_STEPS) throw new VibeRunError('format', FORMAT_MESSAGES.explain)
  }
  const truncated = result.stopReason === 'length'
  const body = toExplanationBody(draft, context.model, { truncated })
  if (body) return noteSha256 ? { ...body, note_sha256: noteSha256 } : body
  if (truncated) throw truncatedError('explain', result.hasText)
  if (!result.hasText) throw new VibeRunError('empty', EMPTY_MESSAGES.explain)
  throw new VibeRunError('format', FORMAT_MESSAGES.explain)
}

export interface BranchResult {
  answer: string
  diagram: VibeDiagram | null
  /** The reply was cut by the output limit; the saved answer is incomplete. */
  output_truncated?: boolean
}

/** Explains a knowledge point (empty thread) or a selected passage inside its thread of branches. */
export async function exploreBranch(
  context: VibeRunContext,
  request: BranchRequest,
  handlers: VibeRunHandlers<BranchDraft> = {},
  signal?: AbortSignal,
): Promise<BranchResult> {
  const note = await readExplainNote(context.scope, signal)
  const noteBodyLanguage = note
    ? detectNoteLanguage(note.text)
    : ((await noteLanguage(context.scope, signal))?.language ?? null)
  const fromQuestion = Boolean(request.question)
  const language = request.question ? detectQuestionLanguage(request.question) : noteBodyLanguage
  const result = await runText(
    context,
    {
      purpose: 'branch',
      systemPrompt: buildBranchSystemPrompt(context.scope, language, fromQuestion ? 'question' : 'note'),
      toolNames: chatToolNames(context.scope),
      message: buildBranchUserPrompt(request),
    },
    (streamed) => handlers.onDraft?.(parseBranch(streamed)),
    handlers.onStep,
    signal,
  )
  const truncated = result.stopReason === 'length'
  const draft = parseBranch(result.text, { truncated })
  if (!draft.answer) {
    if (truncated) throw truncatedError('branch', result.hasText)
    if (!result.hasText) throw new VibeRunError('empty', EMPTY_MESSAGES.branch)
    throw new VibeRunError('format', FORMAT_MESSAGES.branch)
  }
  return {
    answer: clipAnswer(draft.answer),
    diagram: storableDiagram(draft.diagram),
    ...(truncated ? { output_truncated: true } : {}),
  }
}
