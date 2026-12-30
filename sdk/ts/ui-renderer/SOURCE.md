# Source

Copied from `deepseek-ai/deepseek-harness` at commit
`9e7a0955611d0ce6ad198b8b750cbb90ee1d120b`, directory `packages/client/ui-renderer`.

- Repository: https://github.com/deepseek-ai/deepseek-harness
- License: MIT (see `LICENSE` in this directory and `sdk/ts/LICENSE`)
- Package version: 0.3.0-rc.4

Adaptations for Skiplec:

- Type-only imports of `@deepseek-ai/dsh-package-manifest` and
  `@deepseek-ai/dsh-client-modules/client` point to the local
  `src/client/styles/module-types.ts` shim.
- `src/client/index.ts` declares the `modules` service on Cordis `Context`
  from the local module-types shim.
- Upstream README files (whose links assume the DSH repository) and tests/build configs are not copied.
