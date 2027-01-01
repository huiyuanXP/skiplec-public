import type { Context } from '@deepseek-ai/cordis'
import { createPluginClient } from '../../sdk/ts/plugin/src/client.ts'
import { API_BASE_URL, ApiError, authFetch } from '../services/api/client'

export interface PluginEntry {
  name?: string
  inject?: string[]
  apply: (ctx: Context) => void | Promise<void>
}

export interface LoadedPlugin {
  dispose: () => Promise<void>
}

/** Turn an ApiError into the Operation failure Response the SDK parses into OperationError. */
function failureResponse(error: ApiError): Response {
  const { statusCode: status } = error
  const body = {
    code: error.code ?? ([502, 503, 504].includes(status) ? 'unavailable' : 'failed'),
    status,
    detail: error.detail ?? error.message,
  }
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const retryAfter = error.headers?.get('Retry-After')
  if (retryAfter) headers.set('Retry-After', retryAfter)
  return new Response(JSON.stringify(body), { status, statusText: error.statusText, headers })
}

async function pluginTransport(path: string, init: RequestInit): Promise<Response> {
  try {
    return await authFetch(`${API_BASE_URL}${path}`, init)
  } catch (error) {
    if (error instanceof ApiError) return failureResponse(error)
    throw error
  }
}

/** Load one optional client plugin in its own isolated context with its own `skiplec` client. */
export async function loadPlugin(ctx: Context, id: string, plugin: PluginEntry): Promise<LoadedPlugin> {
  const scope = ctx.isolate('skiplec')
  const removeService = scope.provide('skiplec', createPluginClient(id, pluginTransport))
  const fiber = scope.plugin({
    name: plugin.name ?? id,
    inject: [...(plugin.inject ?? []), 'skiplec'],
    apply(pluginCtx) {
      return plugin.apply(pluginCtx)
    },
  })
  try {
    await fiber.await()
  } catch (error) {
    await fiber.dispose()
    await removeService()
    throw error
  }
  return {
    async dispose() {
      try {
        await fiber.dispose()
      } finally {
        await removeService()
      }
    },
  }
}
