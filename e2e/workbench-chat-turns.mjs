import assert from 'node:assert/strict'

const collection = '/api/conversations/'
export const turnPath = /^\/api\/conversations\/([^/]+)\/turns$/
const now = () => new Date().toISOString()

function summary({ id, title, model, provider, thinking, note_id, date, updated_at, resource_scope, custom_instruction, messages }) {
  return {
    id,
    title,
    model,
    provider: provider ?? null,
    thinking: thinking ?? null,
    note_id,
    date,
    updated_at,
    resource_scope,
    custom_instruction,
    message_count: messages.length,
  }
}

function start(conversation, body) {
  const { turn_id: id, user_message: question, parent_id, replace_from, model, provider, rewrite_of } = body
  assert.ok(id && model)
  assert.notEqual(Boolean(question), Boolean(parent_id))
  const messages = conversation.messages
  if (question) {
    assert.ok(question.id && question.content)
    assert.ok(!question.parent_id || messages.some((m) => m.id === question.parent_id))
    messages.push({ ...question, role: 'user', timestamp: now() })
  } else {
    assert.ok(messages.some((m) => m.id === parent_id && m.role === 'user'))
    if (replace_from) {
      assert.ok(messages.some((m) => m.id === replace_from && m.parent_id === parent_id))
      const removed = new Set([replace_from])
      conversation.messages = messages.filter((message) => {
        if (removed.has(message.parent_id)) removed.add(message.id)
        return !removed.has(message.id)
      })
    }
  }

  const item = {
    id,
    model,
    provider: provider ?? null,
    rewrite_of: rewrite_of ?? null,
    conversation_id: conversation.id,
    parent_id: question?.id ?? parent_id,
    status: 'running',
  }
  conversation.active_turn = item
  conversation.updated_at = now()
  conversation.model = model
  conversation.provider = provider ?? null
  conversation.thinking = body.thinking ?? null
  const events = []
  const result = { content: '', steps: [], meta: {}, client_error: false, output_truncated: false }
  let settled
  return {
    item,
    body,
    after: [],
    push(event) {
      assert.equal(item.status, 'running')
      events.push({ seq: events.length + 1, event })
      if (event.type === 'text') result.content += event.delta
      if (event.type === 'step') {
        const { step } = event
        const index = result.steps.findIndex(({ id }) => id === step.id)
        result.steps[index < 0 ? result.steps.length : index] = step
        if (step.kind === 'note') result.content = ''
      }
      if (event.type === 'meta') {
        result.meta = { ...event }
        delete result.meta.type
      }
    },
    finish(status = 'completed', error, lost = false) {
      assert.equal(item.status, 'running')
      item.status = status
      result.error = error
      settled = { type: 'settled', turn_id: id, status, lost, result }
      conversation.active_turn = null
      conversation.updated_at = now()
      conversation.messages.push({
        id,
        model,
        provider,
        rewrite_of,
        parent_id: item.parent_id,
        role: 'assistant',
        timestamp: now(),
        content: result.content,
        steps: result.steps,
        sources: result.meta.sources,
        truncated: result.meta.truncated,
        status: status === 'completed' ? undefined : status,
        error,
      })
    },
    reply(delta) {
      this.push({ type: 'text', delta })
      this.finish()
    },
    stream(cursor) {
      assert.match(cursor, /^\d+$/)
      const after = Number(cursor)
      assert.ok(after <= events.length)
      this.after.push(after)
      // Each partial response ends here so the next subscription has to carry its cursor.
      const frames = events.slice(after)
      if (settled) frames.push(settled)
      else frames.unshift({ type: 'status', status: item.status })
      return {
        contentType: 'text/event-stream',
        body: frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
      }
    },
  }
}

export function chatTurns(api, onStart) {
  const conversations = new Map()
  const turns = new Map()
  const starts = new Map()
  const submissions = []
  api(({ method, path, url, request }) => {
    if (method === 'GET' && path === collection) {
      const noteId = url.searchParams.get('note_id')
      return { json: [...conversations.values()].filter((c) => !noteId || c.note_id === noteId).map(summary) }
    }
    if (method === 'GET' && path.startsWith(collection)) {
      const conversation = conversations.get(path.slice(collection.length))
      if (conversation) return { json: conversation }
    }
    const submit = path.match(turnPath)
    if (method === 'POST' && submit) {
      const id = submit[1]
      const body = request.postDataJSON()
      submissions.push(body)
      let conversation = conversations.get(id)
      const existing = turns.get(body.turn_id)
      if (existing) {
        assert.equal(existing.item.conversation_id, id)
        return { status: 200, json: { turn: existing.item, conversation: summary(conversation) } }
      }
      if (!conversation) {
        assert.ok(body.create)
        conversation = { ...body.create, id, date: now(), messages: [] }
        conversations.set(id, conversation)
      }
      if (conversation.active_turn) {
        return { status: 409, json: { detail: { code: 'TURN_ACTIVE', turn: conversation.active_turn } } }
      }
      const turn = start(conversation, body)
      turns.set(body.turn_id, turn)
      starts.set(body.turn_id, (starts.get(body.turn_id) ?? 0) + 1)
      const json = { turn: { ...turn.item }, conversation: summary(conversation) }
      onStart(turn)
      return { status: 201, json }
    }
    const match = path.match(/^\/api\/agent\/turns\/([^/]+)\/(events|stop)$/)
    if (!match) return
    const turn = turns.get(match[1])
    // A submission the server never received leaves no turn to stop; the client checks for it after a local stop.
    if (method === 'POST' && match[2] === 'stop' && !turn) {
      return { status: 404, json: { detail: 'Turn not found' } }
    }
    assert.ok(turn, 'Known Chat turn ' + match[1])
    if (method === 'GET' && match[2] === 'events') return turn.stream(url.searchParams.get('after'))
    if (method === 'POST' && match[2] === 'stop') {
      if (turn.item.status === 'running') turn.finish('stopped')
      return { json: { turn_id: turn.item.id, status: turn.item.status } }
    }
  })
  return { starts, submissions, conversations }
}
