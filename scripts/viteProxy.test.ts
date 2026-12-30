// @vitest-environment node
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import type { Server } from 'node:net'
import { createServer } from 'vite'
import { expect, it, vi } from 'vitest'

function serverUrl(server: Server) {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener')
  return new URL(`http://127.0.0.1:${address.port}`)
}

it('preserves the browser Host and Origin on API and storage requests', async () => {
  const target = createHttpServer(({ headers, url }, response) => {
    response.end(JSON.stringify({ host: headers.host, origin: headers.origin, url }))
  })
  target.listen(0, '127.0.0.1')
  await once(target, 'listening')
  try {
    vi.stubEnv('VITE_PROXY_TARGET', serverUrl(target).origin)
    const vite = await createServer({
      envFile: false,
      optimizeDeps: { noDiscovery: true },
      server: { host: '127.0.0.1', port: 0, middlewareMode: false, hmr: false },
    })
    try {
      // The React plugin adds dependencies even when discovery is disabled.
      vite.config.optimizeDeps.include = []
      const server = vite.httpServer
      if (!server) throw new Error('Expected a Vite HTTP server')
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const { host, origin } = serverUrl(server)
      for (const url of ['/api/example', '/my-app-storage/chart.png?size=large']) {
        for (const pageOrigin of [origin, 'https://other.example']) {
          const response = await fetch(origin + url, { headers: { Origin: pageOrigin } })
          expect(await response.json()).toEqual({ host, origin: pageOrigin, url })
        }
      }
    } finally {
      await vite.close()
    }
  } finally {
    vi.unstubAllEnvs()
    await new Promise<void>((resolve) => target.close(() => resolve()))
  }
})
