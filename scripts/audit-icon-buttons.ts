/**
 * Prints the icon-only control audit. Run with
 * `corepack pnpm exec vite-node scripts/audit-icon-buttons.ts [--json]`.
 */
import { fileURLToPath } from 'node:url'
import { auditIconButtons, describeFindings } from './iconButtonAudit'

const root = fileURLToPath(new URL('..', import.meta.url))
const result = auditIconButtons(root)

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log(`scanned ${result.scannedFiles} files`)
  console.log(`icon-only controls: ${result.controls.length}`)
  console.log(`with a Tooltip: ${result.controls.filter((control) => control.tooltip).length}`)
  console.log(`without an accessible name: ${result.missingName.length}`)
  console.log(`without a Tooltip: ${result.missingTooltip.length}`)
  console.log(`with a raw title: ${result.duplicateTitle.length}`)
  const findings = describeFindings(result)
  if (findings) console.log(`\n${findings}`)
}
