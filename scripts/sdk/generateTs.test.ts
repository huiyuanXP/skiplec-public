// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { jobOperations, sourcePageText } from '@skiplec/client'
import * as definitions from '../../sdk/ts/client/src/definitions.gen.ts'
import { generateTypeScript, type OperationContract } from './generateTs.ts'

const sdk = new URL('../../sdk/', import.meta.url)
const contract: OperationContract = JSON.parse(await readFile(new URL('operations.json', sdk), 'utf8'))
const drift = 'Generated SDK is out of date; run: pnpm sdk:generate'

async function checkGeneratedFiles(contract: OperationContract) {
  const files = await generateTypeScript(contract)
  for (const [name, expected] of Object.entries(files)) {
    const actual = await readFile(new URL(`ts/client/src/${name}`, sdk))
    if (!actual.equals(Buffer.from(expected))) throw new Error(`${drift} (${name})`)
  }
}

it('matches the checked-in SDK byte for byte', async () => {
  await checkGeneratedFiles(contract)
})

it('reports how to regenerate after the contract changes', async () => {
  const changed = structuredClone(contract)
  changed.operations[0].description += ' (changed)'
  await expect(checkGeneratedFiles(changed)).rejects.toThrow(drift)
})

it('generates deterministic source with typed Pydantic tuples', async () => {
  const files = await generateTypeScript(contract)
  expect(await generateTypeScript(contract)).toEqual(files)
  expect(files['operations.gen.ts']).toContain('time_range: [number, number] | null')
})

it('exports each operation in camel case with the complete standalone input schema', () => {
  expect(sourcePageText.name).toBe('source.page_text')
  expect(Object.keys(definitions)).toHaveLength(contract.operations.length)
  for (const { name, description, input_schema, mode } of contract.operations) {
    const [first, ...rest] = name.split(/[._]/)
    const key = first + rest.map((part) => part[0].toUpperCase() + part.slice(1)).join('')
    expect(definitions[key as keyof typeof definitions]).toEqual({ name, description, inputSchema: input_schema })
    expect(jobOperations.has(name)).toBe(mode === 'job')
  }
})
