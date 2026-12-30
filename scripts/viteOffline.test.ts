// @vitest-environment node
import { build, resolveConfig, type Rollup } from 'vite'
import { expect, it, vi } from 'vitest'
import { buildOfflineNoteTemplate, formatLicenses, offlineNotePlugin } from '../vite.offline'

vi.mock('vite', async (original) => {
  const vite = await original<typeof import('vite')>()
  return { ...vite, build: vi.fn(vite.build) }
})

it('includes the bundled PDF and Panzoom terms in the offline HTML comment', async () => {
  const html = await buildOfflineNoteTemplate(process.cwd())
  const notices = html.split('<!-- Embedded asset licenses:\n')[1]?.split('-->')[0]
  expect(notices).toContain('Neither the name of Adobe Systems Incorporated nor the names')
  expect(notices).toContain('// Copyright 2014 PDFium Authors. All rights reserved.')
  expect(notices).toContain('//    * Neither the name of Google Inc. nor the names of its')
  expect(notices).toContain('with Reserved Font Name Liberation.')
  expect(notices).toContain('Original or Modified Versions, may be sold by itself.')
  expect(notices).toContain('Copyright 2016-2019 Timmy Willison')
}, 120_000)

it.each([
  ['the app', undefined, 1],
  ['another entry', 'e2e/pdf-viewer-smoke.html', 0],
])('builds the template ahead of the module graph for %s', async (_name, input, ahead) => {
  const nestedBuild = vi.mocked(build).mockClear()
  nestedBuild.mockResolvedValueOnce({
    output: [{ type: 'asset', fileName: 'THIRD_PARTY_LICENSES.txt', source: 'license --> embedded' }],
  } as Rollup.RollupOutput)
  const plugin = offlineNotePlugin()
  await resolveConfig({ configFile: false, plugins: [plugin], build: { rollupOptions: { input } } }, 'build')
  const emitFile = vi.fn(() => 'ref')
  const context = { emitFile } as unknown as Rollup.PluginContext
  await (plugin.buildStart as () => Promise<void>).call(context)
  expect(nestedBuild).toHaveBeenCalledTimes(ahead)

  await (plugin.load as (id: string) => Promise<string>).call(context, '\0virtual:offline-note-template')
  expect(nestedBuild).toHaveBeenCalledTimes(1)
  expect(emitFile).toHaveBeenCalledOnce()
  expect(emitFile).toHaveBeenCalledWith(
    expect.objectContaining({
      source: expect.stringContaining('<!-- Embedded asset licenses:\nlicense --&gt; embedded\n-->'),
    }),
  )
})

it('groups identical licenses across packages and versions while retaining separate notices', () => {
  const pkg = { name: 'a', version: '1', license: 'MIT', licenseText: 'full text', noticeText: null, homepage: null }
  const text = formatLicenses([pkg, { ...pkg, version: '2' }, { ...pkg, name: 'b' }])
  expect(text).toBe('- a@1 (MIT)\n- a@2 (MIT)\n- b@1 (MIT)\nfull text')
  expect(formatLicenses([{ ...pkg, noticeText: 'credit' }])).toContain('full text\n\ncredit')
})

it('gives a source and license identifier for packages without license files', () => {
  const pkg = {
    name: 'a',
    version: '1',
    license: 'ISC',
    licenseText: null,
    noticeText: null,
    homepage: 'https://example.org',
  }
  expect(formatLicenses([pkg])).toContain('a@1 (ISC) — https://example.org')
  expect(formatLicenses([{ ...pkg, homepage: null }])).toContain('https://www.npmjs.com/package/a')
})
