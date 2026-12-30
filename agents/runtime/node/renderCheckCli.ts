// JSON on stdin -> render checks on stdout, no model call. Input is one of
// {"markdown"} -> {blocks, issues}, {"blocks": [{id, text}]} -> {issues},
// {"formulas": [{latex, display}]} -> {formulas: [{ok, error, mathml}]}.
// Failures print {"error": "..."} and exit 1.
import { checkBlocks, checkFormulas, checkMarkdown } from './markdownRender.ts'

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

try {
  const input = JSON.parse(await readStdin())
  const output =
    typeof input.markdown === 'string'
      ? checkMarkdown(input.markdown)
      : Array.isArray(input.blocks)
        ? { issues: checkBlocks(input.blocks) }
        : Array.isArray(input.formulas)
          ? { formulas: checkFormulas(input.formulas) }
          : null
  if (!output) throw new Error('Expected markdown, blocks or formulas')
  process.stdout.write(JSON.stringify(output))
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
  process.exitCode = 1
}
