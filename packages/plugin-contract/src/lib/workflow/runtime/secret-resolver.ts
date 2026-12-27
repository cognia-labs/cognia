/**
 * The plugin contract's share of `lib/workflow/runtime/secret-resolver.ts`, which re-exports these.
 */
/**
 * Hands a workflow step the key its credential ref names.
 *
 * A key belongs to one site, so the step says where it is about to send it.
 * `resolve` answers `undefined` when this machine has no such key, and throws
 * when the ref is not a key made for workflows or belongs to another site.
 */
export interface SecretResolver {
  resolve(refId: string, url: string): Promise<string | undefined>
}
