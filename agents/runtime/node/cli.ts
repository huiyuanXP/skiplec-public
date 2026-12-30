// JSON on stdin -> runNodeAgent -> JSON on stdout (NDJSON with `"stream": true`). Failures print
// {"error": "..."} (plus the partial final_text/steps/usage when the run itself failed) and exit 1.
import { runCli } from './cliRun.ts'

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

process.exitCode = await runCli(await readStdin(), process.env, (chunk) => process.stdout.write(chunk))
