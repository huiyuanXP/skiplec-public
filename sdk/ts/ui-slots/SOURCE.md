# Source

Copied from `deepseek-ai/deepseek-harness` at commit
`9e7a0955611d0ce6ad198b8b750cbb90ee1d120b`, directory `packages/client/ui-slots`.

- Repository: https://github.com/deepseek-ai/deepseek-harness
- License: MIT (see `LICENSE` in this directory and `sdk/ts/LICENSE`)
- Package version: 0.3.0-rc.4

Adaptations for Skiplec:

- Type-only imports of `@deepseek-ai/dsh-client-store` point to the local
  `src/client/store-contract.ts` copy of that package's contract.
- `src/client/store.ts`, `src/client/index.ts` and `src/client/renderer.ts` use
  that local contract.
- `src/client/index.ts` accepts an optional `meta` registration option and keeps
  it on the stored entry's `options.meta` so Skiplec can project panel and
  settings metadata from `entriesOfSlot` without a second registry.
- Upstream README files (whose links assume the DSH repository) and tests/build configs are not copied.
