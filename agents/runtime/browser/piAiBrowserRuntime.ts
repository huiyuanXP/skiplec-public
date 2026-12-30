// pi-agent-core imports pi-ai's root even when a custom proxy stream is supplied.
// Re-export only the runtime helpers it uses so Vite does not bundle every
// provider SDK (and their Node-only optional peers) into the browser app.
export { EventStream } from '../../../node_modules/@mariozechner/pi-ai/dist/utils/event-stream.js'
export { parseStreamingJson } from '../../../node_modules/@mariozechner/pi-ai/dist/utils/json-parse.js'
export { validateToolArguments } from '../../../node_modules/@mariozechner/pi-ai/dist/utils/validation.js'

export function streamSimple(): never {
  throw new Error('Direct pi provider streams are disabled; use the authenticated Chat proxy.')
}
