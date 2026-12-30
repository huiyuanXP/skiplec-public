import { readFile, writeFile } from 'node:fs/promises'
import { generateTypeScript } from './generateTs.ts'

const sdk = new URL('../../sdk/', import.meta.url)
const contract = JSON.parse(await readFile(new URL('operations.json', sdk), 'utf8'))
const files = await generateTypeScript(contract)
for (const [name, content] of Object.entries(files)) {
  await writeFile(new URL(`ts/client/src/${name}`, sdk), content)
}
