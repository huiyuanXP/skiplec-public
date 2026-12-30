/**
 * Minimal module-loader types needed by the copied ui-renderer DocumentStyles.
 * Types mirror deepseek-ai/deepseek-harness packages/util/package-manifest and
 * packages/client/modules (commit 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b, MIT).
 */
export interface ClientModuleMeta {
  stylesheets?: Record<string, {
    text(context: { asset: (reference: string) => string }): string
  }>
}

export interface ClientModuleRecord {
  readonly id: string
  readonly ownerId: string
  readonly edges: readonly string[]
  readonly isolation: { readonly style: boolean }
  meta?: () => ClientModuleMeta
}

export interface ClientModuleLoader {
  subscribeModules(listener: () => void): () => void
  activeRecords(): Iterable<ClientModuleRecord>
  resolveAsset(reference: string): string
}
