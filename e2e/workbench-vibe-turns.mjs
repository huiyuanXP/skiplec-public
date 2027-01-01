import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { modelCatalogFor, workbenchResponse } from './workbench-fixture.mjs'

const TURN_PATH = /^\/api\/vibe-study\/notes\/([^/]+)\/turns$/
const TURN_ID_PATH = /^\/api\/vibe-study\/turns\/([^/]+)$/
const TURN_SAVE_PATH = /^\/api\/vibe-study\/turns\/([^/]+)\/save$/
const EVENTS_PATH = /^\/api\/agent\/turns\/([^/]+)\/events$/
const TREE_PATH = /^\/api\/vibe-study\/(notes|points)\/([^/]+)\/tree$/
const EXPLANATION_PATH = /^\/api\/vibe-study\/notes\/([^/]+)\/explanation$/
const RETELL_PATH = /^\/api\/vibe-study\/notes\/([^/]+)\/retell$/
const DELETE_NOTE_PATH = /^\/api\/html_notes\/task\/([^/]+)$/
const DEFAULT_MODELS = [{ id: 'smoke-model', name: 'Smoke model' }]

function timestamp() {
  // Distinct stored versions keep the explanation's created_at useful as a retell target.
  const step = timestamp.step++
  return new Date(Date.UTC(2026, 0, 1) + step * 1000).toISOString()
}
timestamp.step = 0

function targetKey(target) {
  return [target.kind, target.created_at ?? null, target.point_id ?? null, target.reply_id ?? null]
}

/** The server's one operation per study session, mirroring `backend/app/vibe_study/requests.py`. */
function sessionOf(taskId, input) {
  if (input.kind === 'explain') return JSON.stringify(['explain', taskId])
  if (input.kind === 'retell') return JSON.stringify(['retell', taskId, input.mode, targetKey(input.target)])
  const tree = input.point_id ? ['point', input.point_id] : ['note', taskId]
  if (input.kind === 'follow') return JSON.stringify(['follow', tree, input.card_id])
  const { anchor } = input
  return JSON.stringify([
    'branch',
    tree,
    input.parent_id,
    anchor.text,
    anchor.source ?? null,
    anchor.turn_id ?? null,
    anchor.start ?? null,
    input.question ?? null,
  ])
}

function explanationReference(body) {
  const steps = (body.steps ?? []).map((step, index) => `${index + 1}. ${step.term ? step.term + ' · ' : ''}${step.say}`)
  return [body.summary, ...steps].join('\n')
}

function versionOf(explanation) {
  const version = { ...explanation }
  delete version.previous
  return version
}

function turnOutput(handle) {
  return handle.status === 'completed' ? (handle.result.meta.output ?? null) : null
}

function studyTurn(handle) {
  const result = handle.result
  return {
    id: handle.id,
    task_id: handle.taskId,
    status: handle.status,
    lost: handle.lost,
    scope: handle.scope,
    model: handle.model,
    provider: handle.provider,
    thinking: handle.thinking,
    input: handle.input,
    error: result.error ?? null,
    error_kind: result.error_kind ?? null,
    save_error: result.save_error ?? null,
    output: turnOutput(handle),
  }
}

function branchOutput(result) {
  return {
    answer: result.answer,
    diagram: result.diagram ?? null,
    ...(result.output_truncated ? { output_truncated: true } : {}),
  }
}

/**
 * A Vibe Study server on Node's side: it keeps turns, explanations, trees and retellings for every
 * tab of the scenario. Scenarios release a turn step by step with `push`, `reply`, `finish` and
 * `failSave`; `reply` stores the answer on the server exactly as the real API does.
 */
export function vibeTurns(api, { notes = [], points = [], models = DEFAULT_MODELS, agents = [] } = {}) {
  const modelList = models.map((model) => (typeof model === 'string' ? { id: model, name: model } : model))
  const modelIds = modelList.map((model) => model.id)
  const agentSources = agents.map((agent) => ({
    source: agent.source,
    provider_id: agent.provider_id ?? agent.source.replace(/^agent:/, ''),
    endpoint_id: '',
    label: agent.label,
    kind: 'agent',
    driver: '',
    is_default: false,
    usable: true,
    code: '',
    reason: '',
    models: (agent.models ?? []).map((model) => ({
      id: model.id,
      label: model.label ?? model.id,
      thinking_options: model.thinking_options ?? [],
      blocked: {},
    })),
  }))
  const turns = new Map()
  const order = []
  const submissions = []
  const stops = []
  const created = []
  const deleted = new Set()
  const explanations = new Map()
  const trees = new Map()
  const retells = new Map()
  const reads = new Map()
  const lists = { count: 0 }
  let orderSeq = 0

  const treeKey = (kind, id) => `${kind}:${id}`
  const treeOf = (kind, id) => {
    const key = treeKey(kind, id)
    let tree = trees.get(key)
    if (!tree) {
      tree = { version: 0, nodes: [] }
      trees.set(key, tree)
    }
    return tree
  }
  const subjectReference = (taskId, target) => {
    if (target.kind === 'explanation') {
      const explanation = explanations.get(taskId)
      if (!explanation || explanation.created_at !== target.created_at) return null
      return explanationReference(explanation)
    }
    const tree = target.kind === 'point_branch' ? treeOf('point', target.point_id) : treeOf('note', taskId)
    for (const node of tree.nodes) {
      if (node.id === target.reply_id) return node.answer
      for (const reply of node.follow_ups ?? []) if (reply.id === target.reply_id) return reply.answer
    }
    return null
  }
  const noteTitle = (taskId) => notes.find((entry) => entry.taskId === taskId)?.title ?? taskId
  const retellStem = (taskId, input) => {
    if (input.target.kind === 'explanation') {
      return `Retell in your own words the idea of the note "${noteTitle(taskId)}".`
    }
    return `Explain this answer in your own words.`
  }

  function openTurns() {
    const latest = new Map()
    for (const handle of order) latest.set(handle.session, handle)
    return [...latest.values()]
      .filter(
        (handle) =>
          !deleted.has(handle.taskId) &&
          (handle.status === 'queued' ||
            handle.status === 'running' ||
            handle.status === 'failed' ||
            (handle.status === 'completed' && !!handle.result.save_error)),
      )
      .sort((left, right) => left.order - right.order)
  }

  function activeTurn(session) {
    return order.find(
      (handle) => handle.session === session && (handle.status === 'queued' || handle.status === 'running'),
    )
  }

  /** Deletes a settled turn with the older turns of its session, as `store.discard` does. */
  function discard(handle) {
    const index = order.indexOf(handle)
    if (index < 0) return
    const removed = new Set(
      order.filter((candidate, position) => position <= index && candidate.session === handle.session),
    )
    for (const item of removed) turns.delete(item.id)
    order.splice(0, order.length, ...order.filter((item) => !removed.has(item)))
  }

  function storeExplanation(taskId, body, model) {
    const previous = explanations.get(taskId)
    const stored = {
      ...body,
      model: body.model ?? model ?? modelIds[0],
      created_at: timestamp(),
      stale: false,
      ...(previous ? { previous: versionOf(previous) } : {}),
    }
    explanations.set(taskId, stored)
    return stored
  }

  function storeReply(handle, output) {
    const { input } = handle
    const kind = input.point_id ? 'point' : 'note'
    const id = input.point_id ?? handle.taskId
    const tree = treeOf(kind, id)
    const reply = {
      answer: output.answer,
      diagram: output.diagram ?? null,
      model: handle.model,
      created_at: timestamp(),
      ...(output.output_truncated ? { output_truncated: true } : {}),
    }
    if (input.kind === 'follow') {
      const card = tree.nodes.find((node) => node.id === input.card_id)
      assert.ok(card, `Follow card ${input.card_id} exists in the ${kind} tree ${id}`)
      assert.ok(
        !(card.follow_ups ?? []).some((item) => item.id === input.reply_id),
        `Follow reply ${input.reply_id} is written once`,
      )
      card.follow_ups = [...(card.follow_ups ?? []), { ...reply, id: input.reply_id, question: input.question }]
    } else {
      let parentId = input.parent_id
      if (parentId === null && input.point_id) {
        const roots = tree.nodes.filter((node) => node.parent_id === null)
        assert.ok(roots.length <= 1, 'A point tree has one root')
        if (roots.length === 1) parentId = roots[0].id
      }
      if (parentId !== null) {
        assert.ok(
          tree.nodes.some((node) => node.id === parentId),
          `Parent card ${parentId} exists in the ${kind} tree ${id}`,
        )
      }
      const duplicate =
        tree.nodes.some((node) => node.id === input.reply_id) ||
        tree.nodes.some((node) => (node.follow_ups ?? []).some((item) => item.id === input.reply_id))
      assert.ok(!duplicate, `Branch reply ${input.reply_id} is written once`)
      tree.nodes.push({
        ...reply,
        id: input.reply_id,
        parent_id: parentId,
        anchor_text: input.anchor.text,
        anchor_source: input.anchor.source ?? null,
        anchor_start: input.anchor.start ?? null,
        anchor_turn_id: input.anchor.turn_id ?? null,
        question: input.question ?? null,
        follow_ups: [],
      })
    }
    tree.version += 1
  }

  function storeRetell(taskId, entry) {
    const stored = retells.get(taskId) ?? []
    if (stored.some((item) => item.id === entry.id)) return
    retells.set(taskId, [entry, ...stored].slice(0, 10))
  }

  function retellEntry(handle, value) {
    const reference = value.reference ?? subjectReference(handle.taskId, handle.input.target)
    assert.ok(reference !== null, `Retell target exists: ${JSON.stringify(handle.input.target)}`)
    return {
      id: handle.id,
      created_at: timestamp(),
      mode: handle.input.mode,
      retelling: handle.input.retelling,
      stem: value.stem ?? retellStem(handle.taskId, handle.input),
      reference,
      verdict: value.verdict,
    }
  }

  function storePendingOutput(handle) {
    const output = handle.result.meta.output
    assert.ok(output, 'The turn has a pending result')
    if (handle.input.kind === 'explain') {
      storeExplanation(handle.taskId, output, handle.model)
      return output
    }
    if (handle.input.kind === 'retell') {
      if (!output.recording) {
        storeRetell(handle.taskId, output.entry)
        output.recording = { kind: 'recorded', count: 1 }
      }
      return output
    }
    storeReply(handle, output)
    return output
  }

  function retrySave(handle) {
    assert.equal(handle.status, 'completed', 'Only a completed turn has a saved result to retry')
    assert.ok(handle.result.save_error, 'Only a turn whose save failed is saved again')
    assert.ok(handle.result.meta.output, 'The unsaved result is kept on the turn')
    handle.result.meta.output = storePendingOutput(handle)
    delete handle.result.save_error
    return handle
  }

  function createTurn(taskId, body) {
    const events = []
    const result = { content: '', steps: [], meta: {}, client_error: false, output_truncated: false }
    const handle = {
      id: body.turn_id,
      taskId,
      session: sessionOf(taskId, body.input),
      input: body.input,
      scope: body.scope,
      model: body.model,
      provider: body.provider ?? null,
      thinking: body.thinking ?? null,
      body,
      order: ++orderSeq,
      status: 'running',
      lost: false,
      events,
      result,
      settled: null,
      push(eventOrEvents) {
        assert.equal(this.status, 'running', 'Events are pushed while the turn runs')
        for (const raw of Array.isArray(eventOrEvents) ? eventOrEvents : [eventOrEvents]) {
          const event = typeof raw === 'string' ? { type: 'text', delta: raw } : raw
          this.events.push({ seq: this.events.length + 1, event })
          if (event.type === 'text') result.content += event.delta
          else if (event.type === 'reset') result.content = ''
          else if (event.type === 'step') {
            const { step } = event
            const index = result.steps.findIndex((item) => item.id === step.id)
            result.steps[index < 0 ? result.steps.length : index] = step
            if (step.kind === 'note') result.content = ''
          } else if (event.type === 'meta') {
            result.meta = { ...result.meta, ...event }
            delete result.meta.type
          }
        }
        return this
      },
      finish(status = 'completed', error, options = {}) {
        assert.equal(this.status, 'running', 'A turn finishes once')
        this.status = status
        this.lost = options.lost ?? false
        if (error !== undefined && error !== null) result.error = error
        else delete result.error
        if (options.errorKind) result.error_kind = options.errorKind
        else delete result.error_kind
        this.settled = { type: 'settled', turn_id: this.id, status, lost: this.lost, result }
        return this
      },
      reply(value) {
        assert.equal(this.status, 'running', 'A turn replies once')
        if (this.input.kind === 'explain') {
          this.result.meta.output = value
          storeExplanation(this.taskId, value, this.model)
        } else if (this.input.kind === 'retell') {
          const entry = retellEntry(this, value)
          const recording = value.recording ?? { kind: 'recorded', count: 1 }
          this.result.meta.output = { entry, recording }
          storeRetell(this.taskId, entry)
        } else {
          const output = branchOutput(value)
          this.result.meta.output = output
          storeReply(this, output)
        }
        return this.finish('completed')
      },
      failSave(reason, value) {
        assert.equal(this.status, 'running', 'A turn finishes once')
        assert.ok(value, 'failSave needs the result that could not be saved')
        if (this.input.kind === 'explain') this.result.meta.output = value
        else if (this.input.kind === 'retell') {
          this.result.meta.output = { entry: retellEntry(this, value), recording: null }
        } else this.result.meta.output = branchOutput(value)
        this.result.save_error = reason
        return this.finish('completed')
      },
      stream(cursor) {
        assert.match(cursor, /^\d+$/)
        const after = Number(cursor)
        assert.ok(after <= this.events.length, 'Events are replayed from the requested cursor')
        const frames = this.events.slice(after)
        if (this.settled) frames.push(this.settled)
        else frames.unshift({ type: 'status', status: this.status })
        return {
          contentType: 'text/event-stream',
          body: frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
        }
      },
    }
    return handle
  }

  function recordSubmission(taskId, body, handle, wasCreated) {
    submissions.push({ ...body, taskId, created: wasCreated, turn: handle })
  }

  function retryableRetell(taskId, input) {
    if (input.kind !== 'retell') return undefined
    const session = sessionOf(taskId, input)
    return openTurns().find(
      (handle) =>
        handle.session === session &&
        handle.status === 'completed' &&
        !!handle.result.save_error &&
        isDeepStrictEqual(handle.input, input),
    )
  }

  function stopTurn(handle) {
    assert.equal(handle.status, 'running', 'Only a running turn can be stopped')
    return handle.finish('stopped')
  }

  api(async (input) => {
    const { method, path, url, request } = input

    if (method === 'GET' && path === '/api/vibe-study/turns') {
      lists.count += 1
      return { json: { turns: openTurns().map(studyTurn) } }
    }
    if (method === 'DELETE' && path === '/api/vibe-study/turns') {
      for (const handle of openTurns()) {
        if (handle.status !== 'queued' && handle.status !== 'running') continue
        stops.push(handle.id)
        stopTurn(handle)
      }
      return { status: 204 }
    }
    const submit = path.match(TURN_PATH)
    if (method === 'POST' && submit) {
      const taskId = decodeURIComponent(submit[1])
      const body = request.postDataJSON()
      assert.ok(body.turn_id && body.model && body.input, 'A study turn carries its id, model and input')
      assert.equal(body.scope?.task_id, taskId, 'The document scope names the note the turn belongs to')
      const existing = turns.get(body.turn_id)
      if (existing) {
        recordSubmission(taskId, body, existing, false)
        return { status: 200, json: studyTurn(existing) }
      }
      if (body.input.kind === 'retell') {
        assert.ok(
          subjectReference(taskId, body.input.target) !== null,
          `Retell target exists: ${JSON.stringify(body.input.target)}`,
        )
        const previous = retryableRetell(taskId, body.input)
        if (previous) {
          retrySave(previous)
          discard(previous)
          recordSubmission(taskId, body, previous, false)
          return { status: 200, json: studyTurn(previous) }
        }
      }
      const active = activeTurn(sessionOf(taskId, body.input))
      if (active) {
        recordSubmission(taskId, body, active, false)
        return { status: 200, json: studyTurn(active) }
      }
      const handle = createTurn(taskId, body)
      turns.set(handle.id, handle)
      order.push(handle)
      created.push(handle)
      recordSubmission(taskId, body, handle, true)
      return { status: 201, json: studyTurn(handle) }
    }
    const save = path.match(TURN_SAVE_PATH)
    if (method === 'POST' && save) {
      const turnId = decodeURIComponent(save[1])
      const handle = turns.get(turnId)
      if (!handle) return { status: 404, json: { detail: 'Turn not found' } }
      if (handle.status !== 'completed' || !handle.result.save_error || !handle.result.meta.output) {
        return { json: studyTurn(handle) }
      }
      retrySave(handle)
      discard(handle)
      return { json: studyTurn(handle) }
    }
    const turnIdPath = path.match(TURN_ID_PATH)
    if (method === 'DELETE' && turnIdPath) {
      const turnId = decodeURIComponent(turnIdPath[1])
      stops.push(turnId)
      const handle = turns.get(turnId)
      if (!handle) return { status: 204 }
      if (handle.status === 'queued' || handle.status === 'running') {
        stopTurn(handle)
      } else {
        discard(handle)
      }
      return { status: 204 }
    }
    const events = path.match(EVENTS_PATH)
    if (method === 'GET' && events) {
      const handle = turns.get(decodeURIComponent(events[1]))
      if (!handle) return { status: 404, json: { detail: 'Turn not found' } }
      return handle.stream(url.searchParams.get('after') ?? '0')
    }
    const treeMatch = path.match(TREE_PATH)
    if (method === 'GET' && treeMatch) {
      const kind = treeMatch[1] === 'points' ? 'point' : 'note'
      const id = decodeURIComponent(treeMatch[2])
      const refusal = await reads.get(id)?.()
      if (refusal) return refusal
      const tree = treeOf(kind, id)
      return {
        json: {
          ...(kind === 'points' ? { point_id: id } : { task_id: id }),
          version: tree.version,
          nodes: tree.nodes,
          ...(tree.rootTrashed ? { root_trashed: true } : {}),
        },
      }
    }
    const explanationMatch = path.match(EXPLANATION_PATH)
    if (method === 'GET' && explanationMatch) {
      const taskId = decodeURIComponent(explanationMatch[1])
      const explanation = explanations.get(taskId)
      if (!explanation) return { status: 404, json: { detail: 'No explanation stored for this note' } }
      return { json: explanation }
    }
    const retellMatch = path.match(RETELL_PATH)
    if (method === 'GET' && retellMatch) {
      const taskId = decodeURIComponent(retellMatch[1])
      const mode = url.searchParams.get('mode')
      const kind = url.searchParams.get('kind')
      let entries = retells.get(taskId) ?? []
      if (mode) entries = entries.filter((entry) => entry.mode === mode)
      if (kind) {
        const target = {
          kind,
          created_at: url.searchParams.get('created_at') ?? undefined,
          point_id: url.searchParams.get('point_id') ?? undefined,
          reply_id: url.searchParams.get('reply_id') ?? undefined,
        }
        const reference = subjectReference(taskId, target)
        entries = reference === null ? [] : entries.filter((entry) => entry.reference === reference)
      }
      return { json: { task_id: taskId, entries } }
    }

    if (method === 'GET' && path === '/api/config/endpoints') {
      const { json } = workbenchResponse(notes[0] ?? {}, input)
      return {
        json: {
          ...json,
          endpoints: json.endpoints.map((endpoint) => ({ ...endpoint, model_ids: modelIds })),
        },
      }
    }
    if (method === 'GET' && path === '/api/config/endpoints/smoke/models') return { json: { models: modelList } }
    if (method === 'GET' && path === '/api/settings/model-catalog') {
      const { json } = workbenchResponse(notes[0] ?? {}, { ...input, path: '/api/config/endpoints' })
      const catalog = modelCatalogFor(json.endpoints.map((endpoint) => ({ ...endpoint, model_ids: modelIds })))
      return { json: { ...catalog, sources: [...catalog.sources, ...agentSources] } }
    }
    if (method === 'POST' && path === '/api/knowledge/match') {
      const text = request.postDataJSON().text ?? ''
      const matches = points.flatMap((point) => {
        const start = text.indexOf(point.term)
        return start < 0
          ? []
          : [{ point, occurrences: [{ start, end: start + point.term.length }] }]
      })
      return {
        json: { point_count: matches.length, matches, suggestion_count: 0, suggestions: [] },
      }
    }
    if (method === 'GET' && path.startsWith('/api/knowledge/points/')) {
      const id = decodeURIComponent(path.slice('/api/knowledge/points/'.length))
      const point = points.find((candidate) => candidate.id === id)
      if (point) return { json: { ...point, answers: [] } }
    }
    if (method === 'POST' && path === '/api/operations/source.document_context') {
      const content = 'A TLB caches page translations.'
      return {
        json: {
          content,
          items: [{ source: 'markdown', label: 'note.md', text: content, page: null, block_id: null }],
          truncated: false,
          next_offset: null,
        },
      }
    }
    if (method === 'GET' && path === '/api/paper_reader/list') return { json: [] }

    if (method === 'GET' && path === '/api/html_notes/list') {
      return { json: notes.filter((entry) => !deleted.has(entry.taskId)).flatMap((entry) => workbenchResponse(entry, input).json) }
    }
    const deleteNote = path.match(DELETE_NOTE_PATH)
    if (method === 'DELETE' && deleteNote) {
      const taskId = decodeURIComponent(deleteNote[1])
      deleted.add(taskId)
      for (const handle of order) {
        if (handle.taskId !== taskId || (handle.status !== 'queued' && handle.status !== 'running')) continue
        stops.push(handle.id)
        stopTurn(handle)
      }
      return { json: { success: true, restorable: true } }
    }
    const entry = notes.find((candidate) => path.split('/').includes(candidate.taskId))
    if (entry) return workbenchResponse(entry, input)
  })

  return {
    turns,
    submissions,
    stops,
    created,
    lists,
    deleted,
    explanations,
    retells,
    reads,
    createdFor: (taskId) => created.filter((handle) => handle.taskId === taskId),
    submissionsFor: (taskId) => submissions.filter((submission) => submission.taskId === taskId),
    turn: (turnId) => turns.get(turnId),
    explanation: (taskId) => explanations.get(taskId),
    retellEntries: (taskId) => retells.get(taskId) ?? [],
    tree: (kind, id) => treeOf(kind, id),
    seedTree(kind, id, state) {
      trees.set(treeKey(kind, id), {
        version: state.version ?? 0,
        nodes: state.nodes ?? [],
        ...(state.rootTrashed ? { rootTrashed: true } : {}),
      })
    },
    seedExplanation(taskId, body) {
      const explanation = {
        model: modelIds[0],
        diagram: null,
        steps: [],
        ...body,
        created_at: body.created_at ?? timestamp(),
        stale: body.stale ?? false,
      }
      explanations.set(taskId, explanation)
      return explanation
    },
    /** Waits until `predicate` is true, then reports a timeout with `message`. */
    async waitFor(predicate, message, timeoutMs = 12_000) {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + (message || 'the Vibe Study server'))
        await sleep(20)
      }
    },
    /** Waits for the page's `count`th submission and checks that there are no more. */
    async asked(count, message = '') {
      await this.waitFor(
        () => submissions.length >= count,
        `${message} (submissions so far: ${submissions.length})`.trim(),
      )
      assert.equal(submissions.length, count, message)
      return submissions[count - 1].turn
    },
  }
}
