import { UsageError, collectSecrets, parseCli, type Env } from './args'
import { SkiplecClient, redactSecrets, requireAdmin, withCliEndpoint, newEndpointId, type CliDeps } from './client'
import { installDomGlobals } from './output'

export interface MainResult {
  exitCode: number
  stdout: string
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export interface MainIo {
  stderr: (line: string) => void
  env?: Env
  endpointId?: string
}

/** Runs the CLI; every API call goes through deps.fetch so tests can inject a fake. */
export async function main(argv: string[], deps: CliDeps, io: MainIo): Promise<MainResult> {
  const env = io.env ?? {}
  // Redaction covers every key source before any argument is parsed, so usage errors stay clean too.
  const secrets = collectSecrets(argv, env)
  const redact = (text: string) => redactSecrets(text, secrets)
  const log = (line: string) => deps.log(redact(line))
  try {
    const parsed = parseCli(argv, env)
    if (parsed.kind === 'help') return { exitCode: 0, stdout: `${parsed.text}\n` }
    const { options } = parsed
    secrets.push(options.apiKey)
    const client = new SkiplecClient(options.api, { ...deps, log })
    if (!LOCAL_HOSTS.has(new URL(options.api).hostname)) {
      log(
        `warning: ${options.api} is not localhost; the CLI is built for local-mode stacks and sends requests without auth headers`,
      )
    }
    await requireAdmin(client)
    installDomGlobals()
    const endpointId = io.endpointId ?? newEndpointId()
    const models = options.command === 'note' ? [options.model, options.parseModel] : [options.model]
    const endpoint = { id: endpointId, baseUrl: options.baseUrl, apiKey: options.apiKey, models }
    const summary = await withCliEndpoint(client, endpoint, async () => {
      if (options.command === 'note') {
        const { runNote, defaultBuildTemplate } = await import('./note')
        const { renderHtmlToPdf } = await import('./chrome')
        return runNote(options, client, endpointId, {
          buildTemplate: defaultBuildTemplate,
          renderPdf: renderHtmlToPdf,
        })
      }
      const { runPaper } = await import('./paper')
      return runPaper(options, client, endpointId)
    })
    return { exitCode: 0, stdout: `${JSON.stringify({ command: options.command, ...summary }, null, 2)}\n` }
  } catch (error) {
    io.stderr(`error: ${redact(error instanceof Error ? error.message : String(error))}`)
    if (error instanceof UsageError) io.stderr('Run "pnpm skiplec --help" for usage.')
    return { exitCode: error instanceof UsageError ? 2 : deps.signal?.aborted ? 130 : 1, stdout: '' }
  }
}
