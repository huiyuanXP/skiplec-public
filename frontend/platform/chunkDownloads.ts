const downloads = new Map<string, Promise<void>>()

async function download(url: string): Promise<void> {
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  await response.arrayBuffer()
}

function pageResources(): Set<string> {
  const resources = document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>(
    'script[src], link[rel="modulepreload"][href], link[rel="stylesheet"][href]',
  )
  return new Set(Array.from(resources, (node) => ('src' in node ? node.src : node.href)))
}

// A failed module fetch stays in the browser's module map until the page reloads.
export async function downloadChunks(urls: string[]): Promise<void> {
  let loaded: Set<string> | undefined
  await Promise.all(
    urls.map((url) => {
      const href = new URL(url, document.baseURI).href
      const pending = downloads.get(href)
      if (pending) return pending
      loaded ??= pageResources()
      const request = loaded.has(href)
        ? Promise.resolve()
        : download(url).catch((error) => {
            downloads.delete(href)
            throw new Error(`Failed to download ${url}: ${error instanceof Error ? error.message : error}`)
          })
      downloads.set(href, request)
      return request
    }),
  )
}
