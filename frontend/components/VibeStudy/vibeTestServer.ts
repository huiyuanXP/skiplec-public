import type { ProviderName, ChatResourceScope } from '../../services/api/types'
import type {
  StudyInput,
  StudyTurn,
  VibeBranchNode,
  VibeExplanation,
  VibeExplanationBody,
  VibeRetellEntry,
  VibeRetellMode,
  VibeRetellTarget,
} from '../../services/api/vibeStudyApi'
import type { TreeKind } from './vibeSessions'

export interface StudySnapshot {
  version: number
  nodes: VibeBranchNode[]
  hidden_count?: number
  root_trashed?: boolean
}

export type StudyOutput = NonNullable<StudyTurn['output']>
export type ServerTurnStatus = StudyTurn['status']

export interface ServerTurnEvent {
  type: 'status' | 'text' | 'reset' | 'step' | 'meta'
  [key: string]: unknown
}

export interface StartTurnBody {
  turn_id: string
  scope: ChatResourceScope
  provider: ProviderName | null
  model: string
  thinking: string | null
  input: StudyInput
}

export interface CapturedRequest {
  method: string
  /** Path without the query string, with `%2F` still encoded. */
  path: string
  search: URLSearchParams
  /** Path segments, decoded. */
  segments: string[]
  body: unknown
  authorization: string | null
  init: RequestInit
}

type Failure = 'offline' | { status: number; detail?: string }
type Override = (request: CapturedRequest) => Response | undefined | Promise<Response | undefined>

interface Subscriber {
  send: (frame: unknown) => void
  close: () => void
}

export interface FakeTurn {
  id: string
  task_id: string
  session: string
  order: number
  status: ServerTurnStatus
  lost: boolean
  scope: ChatResourceScope
  model: string
  provider: ProviderName | null
  thinking: string | null
  input: StudyInput
  error: string | null
  error_kind: string | null
  save_error: string | null
  output: StudyOutput | null
  content: string
  steps: Array<{ id: string; kind?: string }>
  events: Array<{ seq: number; event: ServerTurnEvent }>
  subscribers: Set<Subscriber>
  settled?: unknown
  discarded: boolean
}

export interface SettleOptions {
  status?: 'completed' | 'failed' | 'stopped'
  output?: StudyOutput | null
  error?: string
  error_kind?: string
  lost?: boolean
  /** The answer is complete, but storing it failed with this reason. */
  save_error?: string
  content?: string
  steps?: Array<{ id: string; kind?: string }>
}

export interface SeedTurn {
  id: string
  task_id: string
  input: StudyInput
  status?: ServerTurnStatus
  scope?: ChatResourceScope
  model?: string
  provider?: ProviderName | null
  thinking?: string | null
  error?: string | null
  error_kind?: string | null
  save_error?: string | null
  lost?: boolean
  output?: StudyOutput | null
  events?: ServerTurnEvent[]
  content?: string
  steps?: Array<{ id: string; kind?: string }>
}

interface RetellRecord {
  taskId: string
  mode: VibeRetellMode
  target: VibeRetellTarget
  entry: VibeRetellEntry
}

interface TrashedBranch {
  kind: TreeKind
  ownerId: string
  node: VibeBranchNode
  followUps: Map<string, VibeBranchNode['follow_ups']>
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status })
}

function problem(status: number, detail: string): Response {
  return json({ detail }, status)
}

function targetOf(search: URLSearchParams): VibeRetellTarget | null {
  const kind = search.get('kind')
  if (kind === 'explanation') return { kind, created_at: search.get('created_at') ?? '' }
  if (kind === 'note_branch') return { kind, reply_id: search.get('reply_id') ?? '' }
  if (kind === 'point_branch')
    return { kind, point_id: search.get('point_id') ?? '', reply_id: search.get('reply_id') ?? '' }
  return null
}

const targetKey = (target: VibeRetellTarget) => JSON.stringify(target, ['kind', 'created_at', 'point_id', 'reply_id'])

function sessionKey(taskId: string, input: StudyInput): string {
  const tree = (pointId: string | null) =>
    pointId === null ? ['note', taskId] : ['point', pointId]
  switch (input.kind) {
    case 'explain':
      return JSON.stringify(['explain', taskId])
    case 'retell':
      return JSON.stringify(['retell', taskId, input.mode, targetKey(input.target)])
    case 'follow':
      return JSON.stringify(['follow', tree(input.point_id), input.card_id])
    case 'branch':
      return JSON.stringify([
        'branch',
        tree(input.point_id),
        input.parent_id,
        input.anchor.text,
        input.anchor.source,
        input.anchor.turn_id,
        input.anchor.start,
        input.question,
      ])
  }
}

const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

/**
 * An in-memory Vibe Study server behind the browser `fetch`. It stores turns, explanations,
 * trees and retellings so tests drive the real API client and turn follower, push streamed
 * events, and settle turns as the backend does.
 */
export function createVibeTestServer() {
  const explanations = new Map<string, VibeExplanation>()
  const noteTrees = new Map<string, StudySnapshot>()
  const pointTrees = new Map<string, StudySnapshot>()
  const retells: RetellRecord[] = []
  const turns = new Map<string, FakeTurn>()
  const trashedExplanations = new Map<string, { taskId: string; explanation: VibeExplanation }>()
  const trashedBranches = new Map<string, TrashedBranch>()
  const requests: CapturedRequest[] = []
  const overrides: Array<{ method: string; pattern: RegExp; handler: Override }> = []
  const failures: Array<{ method: string; pattern: RegExp; failure: Failure }> = []
  const heldFailures: Array<{ method: string; pattern: RegExp; failure: Failure }> = []
  let order = 0
  let deleteSeq = 0
  let createdSeq = 0
  /** Storing a completed answer fails with this reason while set. */
  let saveFailure: string | null = null

  const now = () => `2026-01-02T00:00:${String(createdSeq++ % 60).padStart(2, '0')}.000Z`

  function treeOf(kind: TreeKind, ownerId: string): StudySnapshot {
    const map = kind === 'note' ? noteTrees : pointTrees
    let tree = map.get(ownerId)
    if (!tree) {
      tree = { version: 0, nodes: [] }
      map.set(ownerId, tree)
    }
    return tree
  }

  function treeBody(kind: TreeKind, ownerId: string): Record<string, unknown> {
    const tree = treeOf(kind, ownerId)
    return {
      ...(kind === 'note' ? { task_id: ownerId } : { point_id: ownerId }),
      version: tree.version,
      nodes: clone(tree.nodes),
      ...(tree.hidden_count !== undefined ? { hidden_count: tree.hidden_count } : {}),
      ...(tree.root_trashed !== undefined ? { root_trashed: tree.root_trashed } : {}),
    }
  }

  function treeForInput(input: StudyInput): { kind: TreeKind; id: string } | null {
    if (input.kind === 'branch' || input.kind === 'follow')
      return input.point_id === null ? { kind: 'note', id: '' } : { kind: 'point', id: input.point_id }
    return null
  }

  function storeOutput(turn: FakeTurn, output: StudyOutput) {
    const { input, task_id: taskId } = turn
    if (input.kind === 'explain') {
      const body = output as VibeExplanationBody
      const previous = explanations.get(taskId) ?? null
      explanations.set(taskId, {
        ...clone(body),
        created_at: now(),
        stale: false,
        previous,
      })
      return
    }
    if (input.kind === 'retell') {
      const saved = output as { entry: VibeRetellEntry; recording: unknown }
      retells.push({
        taskId,
        mode: input.mode,
        target: clone(input.target),
        entry: clone(saved.entry),
      })
      return
    }
    const branch = output as { answer: string; diagram: VibeBranchNode['diagram']; output_truncated?: boolean }
    const key = treeForInput(input)
    if (!key) return
    const ownerId = key.kind === 'note' ? taskId : key.id
    const tree = treeOf(key.kind, ownerId)
    const nodes = tree.nodes
    const existingNode = nodes.find((node) => node.id === input.reply_id)
    if (existingNode) return
    if (input.kind === 'branch') {
      const anchor = input.anchor
      nodes.push({
        id: input.reply_id,
        parent_id: input.parent_id,
        anchor_text: anchor.text,
        anchor_source: anchor.source ?? null,
        anchor_start: anchor.start ?? null,
        anchor_turn_id: anchor.turn_id ?? null,
        question: input.question ?? null,
        answer: branch.answer,
        diagram: branch.diagram ?? null,
        model: turn.model,
        created_at: now(),
        ...(branch.output_truncated ? { output_truncated: true } : {}),
      })
    } else {
      const card = nodes.find((node) => node.id === input.card_id)
      if (!card) return
      card.follow_ups = [
        ...(card.follow_ups ?? []),
        {
          id: input.reply_id,
          question: input.question,
          answer: branch.answer,
          diagram: branch.diagram ?? null,
          model: turn.model,
          created_at: now(),
          ...(branch.output_truncated ? { output_truncated: true } : {}),
        },
      ]
    }
    tree.version += 1
  }

  function turnDto(turn: FakeTurn): StudyTurn {
    return {
      id: turn.id,
      task_id: turn.task_id,
      status: turn.status,
      lost: turn.lost,
      scope: clone(turn.scope),
      model: turn.model,
      provider: turn.provider,
      thinking: turn.thinking,
      input: clone(turn.input),
      error: turn.error,
      error_kind: turn.error_kind,
      save_error: turn.save_error,
      output: turn.status === 'completed' ? clone(turn.output) : null,
    }
  }

  function settledFrame(turn: FakeTurn) {
    return {
      type: 'settled',
      turn_id: turn.id,
      status: turn.status,
      lost: turn.lost,
      result: {
        content: turn.content,
        steps: clone(turn.steps),
        meta: turn.status === 'completed' ? { output: clone(turn.output) } : {},
        ...(turn.error ? { error: turn.error } : {}),
        ...(turn.error_kind ? { error_kind: turn.error_kind } : {}),
        ...(turn.save_error ? { save_error: turn.save_error } : {}),
        client_error: false,
        output_truncated: false,
      },
    }
  }

  function finishTurn(turn: FakeTurn) {
    const frame = settledFrame(turn)
    turn.settled = frame
    for (const subscriber of [...turn.subscribers]) {
      subscriber.send(frame)
      subscriber.close()
    }
    turn.subscribers.clear()
  }

  function makeTurn(input: SeedTurn & { session?: string }): FakeTurn {
    const session = input.session ?? sessionKey(input.task_id, input.input)
    const turn: FakeTurn = {
      id: input.id,
      task_id: input.task_id,
      session,
      order: order++,
      status: input.status ?? 'running',
      lost: input.lost ?? false,
      scope: input.scope ?? { kind: 'html_note', task_id: input.task_id, file_name: 'note.md' },
      model: input.model ?? 'model-a',
      provider: input.provider ?? null,
      thinking: input.thinking ?? null,
      input: clone(input.input),
      error: input.error ?? null,
      error_kind: input.error_kind ?? null,
      save_error: input.save_error ?? null,
      output: input.output ?? null,
      content: input.content ?? '',
      steps: input.steps ?? [],
      events: (input.events ?? []).map((event, index) => ({ seq: index + 1, event })),
      subscribers: new Set(),
      discarded: false,
    }
    turns.set(turn.id, turn)
    return turn
  }

  function openTurns(): FakeTurn[] {
    const latest = new Map<string, FakeTurn>()
    for (const turn of turns.values()) {
      if (
        turn.discarded ||
        (turn.status !== 'queued' &&
          turn.status !== 'running' &&
          turn.status !== 'failed' &&
          !(turn.status === 'completed' && turn.save_error !== null))
      )
        continue
      const current = latest.get(turn.session)
      if (!current || current.order < turn.order) latest.set(turn.session, turn)
    }
    return [...latest.values()].sort((left, right) => left.order - right.order)
  }

  function applySave(turn: FakeTurn): Response {
    if (saveFailure !== null) return problem(503, saveFailure)
    if (turn.output) storeOutput(turn, turn.output)
    turn.save_error = null
    turn.discarded = true
    return json(turnDto(turn))
  }

  function eventsResponse(turn: FakeTurn, after: number): Response {
    const encoder = new TextEncoder()
    let subscriber: Subscriber | undefined
    const send = (controller: ReadableStreamDefaultController<Uint8Array>, frame: unknown) => {
      try {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
      } catch {
        // The reader went away.
      }
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        subscriber = {
          send: (frame) => send(controller, frame),
          close: () => {
            try {
              controller.close()
            } catch {
              // Already closed.
            }
          },
        }
        for (const item of turn.events) if (item.seq > after) send(controller, { seq: item.seq, event: item.event })
        if (turn.settled) {
          send(controller, turn.settled)
          subscriber.close()
          return
        }
        turn.subscribers.add(subscriber)
      },
      cancel() {
        if (subscriber) turn.subscribers.delete(subscriber)
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  function deleteBranch(kind: TreeKind, ownerId: string, nodeId: string, version: number | null): Response {
    const tree = treeOf(kind, ownerId)
    if (version !== null && version !== tree.version)
      return problem(409, 'The study tree changed since it was loaded')
    const removed = new Set<string>()
    const collect = (id: string) => {
      removed.add(id)
      for (const node of tree.nodes) if (node.parent_id === id) collect(node.id)
    }
    collect(nodeId)
    if (!removed.has(nodeId)) return json({ success: true, version: tree.version, nodes: tree.nodes, trash_id: nodeId })
    const index = tree.nodes.findIndex((node) => node.id === nodeId)
    const node = tree.nodes[index]
    const trashId = `${nodeId}.${String(++deleteSeq).padStart(12, '0')}`
    trashedBranches.set(trashId, {
      kind,
      ownerId,
      node: clone(node),
      followUps: new Map(tree.nodes.map((item) => [item.id, clone(item.follow_ups)])),
    })
    tree.nodes = tree.nodes.filter((item) => !removed.has(item.id))
    tree.version += 1
    return json({
      ...(kind === 'note' ? { task_id: ownerId } : { point_id: ownerId }),
      version: tree.version,
      nodes: clone(tree.nodes),
      ...(tree.hidden_count !== undefined ? { hidden_count: tree.hidden_count } : {}),
      ...(tree.root_trashed !== undefined ? { root_trashed: tree.root_trashed } : {}),
      trash_id: trashId,
    })
  }

  async function defaultResponse(request: CapturedRequest): Promise<Response> {
    const { method, segments, search } = request
    const body = request.body as Record<string, unknown> | undefined
    if (segments[0] === 'vibe-study') {
      if (segments[1] === 'turns') {
        if (segments.length === 2 && method === 'GET') return json({ turns: openTurns().map(turnDto) })
        if (segments.length === 2 && method === 'DELETE') {
          for (const turn of turns.values()) {
            if (turn.status !== 'queued' && turn.status !== 'running') continue
            turn.status = 'stopped'
            finishTurn(turn)
          }
          return new Response(null, { status: 204 })
        }
        if (segments.length === 3 && method === 'DELETE') {
          const turn = turns.get(segments[2])
          if (turn) {
            if (turn.status === 'queued' || turn.status === 'running') {
              turn.status = 'stopped'
              finishTurn(turn)
            } else {
              turn.discarded = true
            }
          }
          return new Response(null, { status: 204 })
        }
        if (segments.length === 4 && segments[3] === 'save' && method === 'POST') {
          const turn = turns.get(segments[2])
          if (!turn) return problem(404, 'Turn not found')
          if (turn.status !== 'completed' || !turn.save_error) return json(turnDto(turn))
          return applySave(turn)
        }
      }
      if (segments[1] === 'notes' && segments[3] === 'turns' && method === 'POST') {
        const taskId = segments[2]
        const start = body as unknown as StartTurnBody
        const existingById = turns.get(start.turn_id)
        if (existingById) return json(turnDto(existingById))
        if (start.input.kind === 'retell') {
          const retell = [...turns.values()].find(
            (turn) =>
              !turn.discarded &&
              turn.session === sessionKey(taskId, start.input) &&
              turn.status === 'completed' &&
              turn.save_error !== null &&
              JSON.stringify(turn.input) === JSON.stringify(start.input),
          )
          if (retell) return applySave(retell)
        } else {
          const session = sessionKey(taskId, start.input)
          const latest = [...turns.values()]
            .filter((turn) => !turn.discarded && turn.session === session)
            .sort((left, right) => right.order - left.order)[0]
          if (latest && latest.status === 'completed' && latest.save_error !== null) {
            const saved = applySave(latest)
            if (saved.status !== 200) return saved
          }
        }
        const busy = [...turns.values()].find(
          (turn) =>
            !turn.discarded &&
            turn.session === sessionKey(taskId, start.input) &&
            (turn.status === 'queued' || turn.status === 'running'),
        )
        if (busy) return json(turnDto(busy))
        const turn = makeTurn({
          id: start.turn_id,
          task_id: taskId,
          input: start.input,
          scope: start.scope,
          model: start.model,
          provider: start.provider ?? null,
          thinking: start.thinking ?? null,
          status: 'running',
        })
        return json(turnDto(turn), 201)
      }
      if (segments[1] === 'notes' && segments[3] === 'explanation') {
        const taskId = segments[2]
        if (method === 'GET') {
          const explanation = explanations.get(taskId)
          return explanation ? json(clone(explanation)) : problem(404, 'No explanation stored for this note')
        }
        if (method === 'DELETE') {
          const explanation = explanations.get(taskId)
          if (!explanation) return problem(404, 'Explanation not found')
          explanations.delete(taskId)
          const deleteId = `${taskId}.${String(++deleteSeq).padStart(12, '0')}`
          trashedExplanations.set(deleteId, { taskId, explanation })
          return json({ success: true, delete_id: deleteId })
        }
      }
      if (segments[1] === 'notes' && segments[3] === 'tree') {
        const taskId = segments[2]
        if (segments.length === 4 && method === 'GET') return json(treeBody('note', taskId))
        if (segments.length === 5 && method === 'DELETE')
          return deleteBranch('note', taskId, segments[4], search.has('base_version') ? Number(search.get('base_version')) : null)
      }
      if (segments[1] === 'points' && segments[3] === 'tree') {
        const pointId = segments[2]
        if (segments.length === 4 && method === 'GET') return json(treeBody('point', pointId))
        if (segments.length === 5 && method === 'DELETE')
          return deleteBranch('point', pointId, segments[4], search.has('base_version') ? Number(search.get('base_version')) : null)
      }
      if (segments[1] === 'notes' && segments[3] === 'retell' && method === 'GET') {
        const taskId = segments[2]
        const mode = search.get('mode')
        const target = targetOf(search)
        const entries = retells
          .filter(
            (record) =>
              record.taskId === taskId &&
              (!mode || record.mode === mode) &&
              (!target || targetKey(record.target) === targetKey(target)),
          )
          .sort((left, right) => right.entry.created_at.localeCompare(left.entry.created_at))
          .map((record) => clone(record.entry))
        return json({ task_id: taskId, entries })
      }
    }
    if (segments[0] === 'agent' && segments[1] === 'turns' && segments[3] === 'events' && method === 'GET') {
      const turn = turns.get(segments[2])
      if (!turn || turn.discarded) return problem(404, 'Turn not found')
      return eventsResponse(turn, Number(search.get('after') ?? 0))
    }
    if (segments[0] === 'html_notes' && segments[1] === 'trash' && segments[4] === 'restore' && method === 'POST') {
      const kind = segments[2]
      const id = segments[3]
      if (kind === 'explanation') {
        const trashed = trashedExplanations.get(id)
        if (trashed) {
          explanations.set(trashed.taskId, trashed.explanation)
          trashedExplanations.delete(id)
        }
      } else if (kind === 'study_branch') {
        const trashed = trashedBranches.get(id)
        if (trashed) {
          const tree = treeOf(trashed.kind, trashed.ownerId)
          tree.nodes.push(trashed.node)
          tree.version += 1
          trashedBranches.delete(id)
        }
      }
      return json({ success: true })
    }
    return problem(404, `Unknown test server route ${method} ${segments.join('/')}`)
  }

  async function handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost')
    const rawPath = url.pathname
    const segments = rawPath
      .replace(/^\/api(?=\/|$)/, '')
      .split('/')
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment))
    const method = (init?.method ?? 'GET').toUpperCase()
    let body: unknown
    if (typeof init?.body === 'string' && init.body) {
      try {
        body = JSON.parse(init.body)
      } catch {
        body = init.body
      }
    }
    const headers = new Headers(init?.headers)
    const request: CapturedRequest = {
      method,
      path: rawPath,
      search: url.searchParams,
      segments,
      body,
      authorization: headers.get('Authorization'),
      init: init ?? {},
    }
    requests.push(request)

    const failure = failures.findIndex(
      (item) => item.method === method && item.pattern.test(request.path),
    )
    if (failure >= 0) {
      const [item] = failures.splice(failure, 1)
      if (item.failure === 'offline') throw new TypeError('offline')
      return problem(item.failure.status, item.failure.detail ?? 'Request failed')
    }
    const held = heldFailures.find((item) => item.method === method && item.pattern.test(request.path))
    if (held) {
      if (held.failure === 'offline') throw new TypeError('offline')
      return problem(held.failure.status, held.failure.detail ?? 'Request failed')
    }
    for (const override of [...overrides].reverse()) {
      if (override.method !== method || !override.pattern.test(request.path)) continue
      const response = await override.handler(request)
      if (response) return response
    }
    return defaultResponse(request)
  }

  const server = {
    fetch: handle as typeof fetch,
    explanations,
    noteTrees,
    pointTrees,
    retells,
    turns,
    requests,
    /** Add a turn that is already on the server, for example from another tab or before a refresh. */
    addTurn(seed: SeedTurn): FakeTurn {
      return makeTurn(seed)
    },
    /** Append one streamed event to a turn, as the provider would. */
    emit(turnId: string, event: ServerTurnEvent) {
      const turn = turns.get(turnId)
      if (!turn) throw new Error(`Unknown turn ${turnId}`)
      const seq = turn.events.length + 1
      turn.events.push({ seq, event })
      if (event.type === 'text') turn.content += String(event.delta ?? '')
      else if (event.type === 'reset') turn.content = ''
      else if (event.type === 'step') {
        const step = (event.step ?? {}) as { id: string; kind?: string }
        const index = turn.steps.findIndex((item) => item.id === step.id)
        turn.steps[index < 0 ? turn.steps.length : index] = step
        if (step.kind === 'note') turn.content = ''
      }
      for (const subscriber of [...turn.subscribers]) subscriber.send({ seq, event })
    },
    /** Finish a turn and deliver its settlement to every follower. */
    settle(turnId: string, options: SettleOptions = {}) {
      const turn = turns.get(turnId)
      if (!turn) throw new Error(`Unknown turn ${turnId}`)
      const status = options.status ?? 'completed'
      turn.status = status
      turn.lost = options.lost ?? false
      turn.content = options.content ?? turn.content
      turn.steps = options.steps ?? turn.steps
      if (status === 'failed') {
        turn.error = options.error ?? 'failed'
        turn.error_kind = options.error_kind ?? null
        turn.output = null
      } else if (status === 'completed') {
        turn.error = null
        turn.error_kind = null
        turn.output = options.output ?? null
        if (options.save_error) {
          turn.save_error = options.save_error
        } else {
          turn.save_error = null
          if (turn.output) storeOutput(turn, turn.output)
        }
      } else {
        turn.error = null
        turn.output = null
        turn.save_error = null
      }
      finishTurn(turn)
      return turn
    },
    setExplanation(taskId: string, explanation: VibeExplanation | null) {
      if (explanation) explanations.set(taskId, clone(explanation))
      else explanations.delete(taskId)
    },
    setTree(kind: TreeKind, id: string, tree: StudySnapshot) {
      const map = kind === 'note' ? noteTrees : pointTrees
      map.set(id, clone(tree))
    },
    addRetell(taskId: string, mode: VibeRetellMode, target: VibeRetellTarget, entry: VibeRetellEntry) {
      retells.push({ taskId, mode, target: clone(target), entry: clone(entry) })
    },
    /** The next matching request is answered by the handler first; returning undefined falls through. */
    override(method: string, pattern: RegExp, handler: Override) {
      overrides.push({ method: method.toUpperCase(), pattern, handler })
    },
    /** The next matching request fails before any route runs. */
    failNext(method: string, pattern: RegExp, failure: Failure) {
      failures.push({ method: method.toUpperCase(), pattern, failure })
    },
    /** Every matching request fails until the returned function turns the switch off. */
    failWhile(method: string, pattern: RegExp, failure: Failure) {
      const entry = { method: method.toUpperCase(), pattern, failure }
      heldFailures.push(entry)
      return () => {
        const index = heldFailures.indexOf(entry)
        if (index >= 0) heldFailures.splice(index, 1)
      }
    },
    /** Storing a completed answer through `/save` fails with this reason while set. */
    setSaveFailure(reason: string | null) {
      saveFailure = reason
    },
    /** Requests matching the method and path pattern, in order. */
    calls(method: string, pattern: RegExp) {
      return requests.filter((request) => request.method === method.toUpperCase() && pattern.test(request.path))
    },
    /** Finish and discard everything; close open streams. */
    reset() {
      for (const turn of turns.values()) {
        for (const subscriber of [...turn.subscribers]) subscriber.close()
        turn.subscribers.clear()
      }
      explanations.clear()
      noteTrees.clear()
      pointTrees.clear()
      retells.length = 0
      turns.clear()
      trashedExplanations.clear()
      trashedBranches.clear()
      requests.length = 0
      overrides.length = 0
      failures.length = 0
      heldFailures.length = 0
      order = 0
      deleteSeq = 0
      createdSeq = 0
      saveFailure = null
    },
  }
  return server
}

export type VibeTestServer = ReturnType<typeof createVibeTestServer>
