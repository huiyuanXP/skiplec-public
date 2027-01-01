import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

const models = [{ id: 'smoke-model', name: 'Smoke model' }]
export const defaultChatInstruction = 'You are a rigorous professor. Be clear, structured, and grounded in the provided note context.'
export const testEndpoint = {
  endpoint_id: 'smoke',
  display_name: 'Smoke endpoint',
  driver: 'openai_chat',
  base_url: 'https://smoke.invalid/v1',
  models_url: '',
  default_model: models[0].id,
  model_ids: [models[0].id],
  max_output_tokens: null,
  is_active: true,
  is_system: false,
  enabled: true,
  api_key_configured: true,
  api_key_hint: '',
}
const endpoint = testEndpoint
export function modelCatalogFor(endpoints) {
  return {
    sources: endpoints.map((config) => {
      const label = config.display_name || config.endpoint_id
      const isDefault = Boolean(config.is_active)
      const disabled = config.enabled === false
      const keyMissing = !isDefault && config.api_key_configured === false
      const usable = !disabled && !keyMissing
      const models = []
      const seen = new Set()
      for (const modelId of config.model_ids ?? []) {
        if (!modelId || seen.has(modelId)) continue
        seen.add(modelId)
        models.push({ id: modelId, label: modelId, thinking_options: [], blocked: {} })
      }
      return {
        source: config.endpoint_id,
        provider_id: 'pi',
        endpoint_id: config.endpoint_id,
        label,
        kind: 'endpoint',
        is_default: isDefault,
        usable,
        code: disabled ? 'endpoint_disabled' : keyMissing ? 'endpoint_key_missing' : '',
        reason: disabled
          ? `Endpoint '${label}' is disabled. Enable it or choose another endpoint.`
          : keyMissing
            ? `Endpoint '${label}' needs an API key.`
            : '',
        models,
        driver: config.driver,
      }
    }),
  }
}
const piProvider = {
  provider_id: 'pi',
  label: 'Pi',
  description: 'Built-in Pi agent',
  extends: 'pi',
  enabled: true,
  available: true,
  unavailable_reason: '',
  models: models.map((model) => ({
    id: model.id,
    label: model.name,
    endpoint_id: endpoint.endpoint_id,
    thinking_options: [],
    hidden: false,
    added: false,
  })),
  modes: [],
  thinking_options: [],
}
const piProfile = {
  profile_id: 'smoke-pi',
  name: models[0].name,
  provider_id: 'pi',
  endpoint_id: endpoint.endpoint_id,
  model: models[0].id,
  mode: '',
  thinking: '',
  system_prompt: '',
}

const pluginDefinitions = [
  {
    id: 'vibe-study',
    title: 'Vibe Study',
    description: 'Walks through notes step by step beside them, with follow-up questions, retelling and self-tests.',
    defaultEnabled: true,
    permissions: [],
  },
  {
    id: 'cheatsheet',
    title: 'Cheat sheet',
    description: "Condenses a course's notes into a one-page printable cheat sheet.",
    defaultEnabled: true,
    permissions: [],
  },
  {
    id: 'example',
    title: 'Example plugin',
    description: 'A reference for plugin developers: writes questions for the open note and lets an Agent answer them.',
    defaultEnabled: false,
    permissions: [
      'agents:read',
      'agents:run',
      'models:invoke',
      'plugin_documents:read',
      'plugin_documents:write',
      'sources:read',
    ],
  },
]

/** One installed plugin as `plugin.list` and `plugin.set_enabled` report it. */
export function pluginView(id, enabled) {
  const definition = pluginDefinitions.find((entry) => entry.id === id)
  assert.ok(definition, 'Unknown plugin id: ' + id)
  return {
    id,
    version: '1.0.0',
    text: { en: { title: definition.title, description: definition.description } },
    status: 'ready',
    error: null,
    enabled,
    default_enabled: definition.defaultEnabled,
    permissions: definition.permissions,
    operations: [],
    purposes: [],
    document_count: 0,
    failed_events: 0,
    last_event_error: null,
  }
}

function defaultPluginList() {
  return {
    plugins: pluginDefinitions.map((definition) => pluginView(definition.id, definition.defaultEnabled)),
    uninstalled: [],
  }
}

export function createNote(name) {
  const title = 'Smoke ' + name
  return {
    taskId: 'smoke-' + name,
    title,
    fileName: title + '.md',
    content: '# ' + title + '\n\n## Summary\n\nThe median of 1, 3, 20 is 3.',
    version: 1,
    writes: [],
    history: [],
    historySeq: 1,
  }
}

function snapshotMeta({ id, created_at, source, size, note_file }) {
  return { id, created_at, source, size, note_file }
}

function addSnapshot(note, source, content) {
  const seq = note.historySeq++
  const id = `2026010${seq}T00000${seq}.000000Z~${source}~note.md`
  note.history.unshift({
    id,
    created_at: new Date(Date.UTC(2026, 0, seq)).toISOString(),
    source,
    size: Buffer.byteLength(content),
    note_file: 'note.md',
    content,
  })
  return id
}

function restoreSnapshot(note, request) {
  const { version } = request.postDataJSON() ?? {}
  const id = decodeURIComponent(request.url().split('/history/')[1].split('/')[0])
  const snapshot = note.history.find((item) => item.id === id)
  if (!snapshot) return { status: 404, json: { detail: 'Version not found' } }
  if (version !== note.version) {
    return {
      status: 409,
      headers: { 'X-Server-Version': String(note.version) },
      json: { detail: 'Version conflict: your version ' + version + ' does not match server version ' + note.version },
    }
  }
  addSnapshot(note, 'restore', note.content)
  note.content = snapshot.content
  note.version++
  return {
    json: {
      success: true,
      version: note.version,
      content: note.content,
      saved_at: new Date().toISOString(),
    },
  }
}

// Both browser tabs see one server version. Only an accepted editor PUT advances it.
export function applyNoteSave(note, body) {
  const { content, version, in_flight_sha256: inFlightSha256 } = body
  assert.equal(typeof content, 'string')
  assert.ok(Number.isInteger(version), 'A note save must carry its base version')
  const matchesVersion = version === note.version
  const matchesInFlight =
    version + 1 === note.version &&
    typeof inFlightSha256 === 'string' &&
    createHash('sha256').update(note.content, 'utf8').digest('hex') === inFlightSha256
  const conflict = !matchesVersion && !matchesInFlight
  note.writes.push({ version, content, status: conflict ? 409 : 200 })
  if (conflict) {
    return {
      status: 409,
      headers: { 'X-Server-Version': String(note.version) },
      json: { detail: 'Version conflict: your version ' + version + ' does not match server version ' + note.version },
    }
  }
  addSnapshot(note, 'edit', note.content)
  note.content = content
  note.version++
  return { json: { success: true, version: note.version, saved_at: new Date().toISOString() } }
}

function saveNote(note, request) {
  return applyNoteSave(note, request.postDataJSON())
}

export function workbenchResponse(note, { method, path, request }) {
  if (method === 'POST' && path === '/api/agent/turns/warm') return { status: 204 }
  if (method === 'DELETE' && path === '/api/vibe-study/turns') return { status: 204 }
  const task = '/api/html_notes/task/' + note.taskId
  if (method === 'PUT' && path === task + '/note') return saveNote(note, request)
  if (method === 'GET' && path === task + '/history') {
    return { json: { versions: note.history.map(snapshotMeta) } }
  }
  if (method === 'POST' && path.startsWith(task + '/history/') && path.endsWith('/restore')) {
    return restoreSnapshot(note, request)
  }
  if (method === 'GET' && path.startsWith(task + '/history/')) {
    const id = decodeURIComponent(path.slice((task + '/history/').length))
    const snapshot = note.history.find((item) => item.id === id)
    if (!snapshot) return { status: 404, json: { detail: 'Version not found' } }
    return { json: snapshot }
  }
  if (method === 'PUT' && path === '/api/progress/notes/' + note.taskId + '/reading') {
    const body = request.postDataJSON()
    for (const batch of [body, ...(body.earlier ?? [])]) {
      assert.match(batch.note_digest, /^[a-f0-9]{64}$/)
      assert.ok(Number.isInteger(batch.chapter_count) && batch.chapter_count >= 1 && batch.chapter_count <= 60)
      assert.ok(batch.chapters.every(({ index }) => index >= 0 && index < batch.chapter_count))
    }
    return {
      json: {
        success: true,
        furthest_fraction: body.furthest_fraction,
        chapters: Array.from({ length: body.chapter_count }, (_, index) =>
          body.chapters.find((chapter) => chapter.index === index) ?? { index, read_fraction: 0 },
        ),
        note_digest: body.note_digest,
      },
    }
  }
  if (method === 'POST' && path === '/api/knowledge/match') {
    return { json: { point_count: 0, suggestion_count: 0, matches: [], suggestions: [] } }
  }
  if (method === 'POST' && /^\/api\/knowledge\/notes\/[^/]+\/suggestions$/.test(path)) {
    return { json: { state: 'idle', job_id: null } }
  }
  if (method === 'GET' && path === task + '/highlights') return { json: { highlights: [] } }
  if (method === 'GET' && path === task + '/translations') return { json: { translations: [] } }
  if (method === 'GET' && path === '/api/settings/toolbar-preferences') return { json: { preferences: null } }
  if (method === 'PUT' && path === '/api/settings/toolbar-preferences') {
    return { json: { preferences: request.postDataJSON() } }
  }
  if (path === '/api/settings/suggested-prompts') {
    if (method === 'GET') return { json: { preferences: null } }
    if (method === 'PUT') return { json: { preferences: request.postDataJSON() } }
  }
  const paperProgress = /^\/api\/progress\/papers\/([^/]+)(\/reading)?$/.exec(path)
  if (paperProgress) {
    const paperId = decodeURIComponent(paperProgress[1])
    if (method === 'GET') return { json: { paper_id: paperId, read_fraction: 0, opened: true } }
    if (method === 'PUT' && paperProgress[2]) {
      return {
        json: {
          paper_id: paperId,
          read_fraction: request.postDataJSON().furthest_fraction ?? 0,
          opened: true,
        },
      }
    }
  }
  if (method === 'POST' && path === '/api/operations/plugin.list') return { json: defaultPluginList() }
  if (method !== 'GET') return
  switch (path) {
    case '/api/auth/me':
      return { json: { username: 'local_user', role: 'admin', display_name: 'Local User' } }
    case '/api/tokens/balance':
      return { json: { balance: 1000000 } }
    case '/api/config/endpoints':
      return { json: { active_endpoint_id: endpoint.endpoint_id, endpoints: [endpoint] } }
    case '/api/config/endpoints/smoke/models':
      return { json: { models } }
    case '/api/settings/agent-providers':
      return { json: { providers: [piProvider] } }
    case '/api/settings/profiles':
      return { json: { profiles: [piProfile] } }
    case '/api/stt/settings':
      return {
        json: {
          settings: {
            endpoint_id: endpoint.endpoint_id,
            model: endpoint.default_model,
            language: '',
            chunk_seconds: null,
            parallel: null,
            timestamps: 'segment',
            updated_at: '2026-12-30T10:00:00Z',
          },
          issue: null,
        },
      }
    case '/api/paper_reader/settings/mineru':
      return { json: { api_token_configured: false, editable: true } }
    case '/api/account/deletion':
      return { json: { scheduled: false, requested_at: null, purge_after: null, days_left: null } }
    case '/api/paper_reader/settings/translation-options':
      return {
        json: {
          translate_tables: true,
          translate_mineru_non_translatable_text: true,
          table_skip_word_threshold: 3,
          force_translate_table_header_edges: true,
        },
      }
    case '/api/settings/model-defaults':
      return {
        json: {
          defaults: Object.fromEntries(
            ['chat', 'note_generation', 'translation', 'vibe_study', 'cheatsheet'].map((purpose) => [
              purpose,
              {
                profile_id: null,
                profile_name: null,
                endpoint_id: endpoint.endpoint_id,
                model: models[0].id,
                thinking: '',
                source: 'fallback',
                invalidated: null,
              },
            ]),
          ),
        },
      }
    case '/api/config/announcement':
      return { json: { en: '', zh: '' } }
    case '/api/settings/model-catalog':
      return { json: modelCatalogFor([endpoint]) }
    case '/api/file_parser/tasks/active':
      return { json: { tasks: [] } }
    case '/api/file_parser/tasks/unfinished-folders':
      return { json: { folders: [] } }
    case '/api/chat/instruction':
      return {
        json: {
          instruction: defaultChatInstruction,
          default_instruction: defaultChatInstruction,
          is_custom: false,
          max_length: 4000,
        },
      }
    case '/api/conversations/':
    case '/api/html_notes/courses/':
    case '/api/html_notes/folders/':
    case '/api/paper_reader/folders':
    case '/api/proposals':
    case '/api/progress/courses':
      return { json: [] }
    case '/api/checkpoints/agent-note-writes':
      return { json: { writes: [], checked_at: new Date().toISOString() } }
    case '/api/html_notes/list':
      return {
        json: [
          {
            task_id: note.taskId,
            file_name: note.fileName,
            display_name: note.title,
            note_type: 'markdown',
            size: Buffer.byteLength(note.content),
            mtime: 1735689600,
            folder_id: null,
            course_id: null,
          },
        ],
      }
    case '/api/quiz/notes/' + note.taskId:
      return { json: { task_id: note.taskId, chapters: [] } }
    case '/api/progress/notes/' + note.taskId:
      return {
        json: {
          task_id: note.taskId,
          title: note.title,
          note_digest: createHash('sha256').update(note.content).digest('hex'),
          opened: true,
          furthest_fraction: 0,
          summary: { completion: 0, status: 'unread', to_verify: true, total: 0, done: 0, started: 0, to_verify_count: 0 },
          chapters: [],
          due_count: 0,
          at_risk_count: 0,
          review_queue: [],
        },
      }
    case '/api/notes/' + note.taskId + '/source-change':
      return { json: { changed: false, kinds: [], changed_at: null } }
    case task + '/content':
      return {
        json: {
          task_id: note.taskId,
          format: 'markdown',
          content: note.content,
          version: note.version,
          updated_at: null,
          chaptered: note.chaptered ?? false,
          outline_fallback: note.outline_fallback ?? null,
        },
      }
    case task + '/markdown/' + encodeURIComponent(note.fileName):
      return { contentType: 'text/markdown', body: note.content }
    case task + '/pdf-manifest':
      return { json: {} }
    case task + '/video-manifest':
      return { json: { videos: [] } }
    case task + '/mineru-layout':
      return { json: { pages: [] } }
    case task + '/highlights':
      return { json: { highlights: [] } }
    case task + '/file/slides_img/all_pages.json':
    case task + '/file/frames/all_pages.json':
      return { json: {} }
    case '/api/vibe-study/turns':
      return { json: { turns: [] } }
    case '/api/vibe-study/notes/' + note.taskId + '/tree':
      return { json: { task_id: note.taskId, nodes: [], version: 0 } }
    case '/api/vibe-study/notes/' + note.taskId + '/explanation':
      return { status: 404, json: { detail: 'No explanation stored for this note' } }
  }
}
