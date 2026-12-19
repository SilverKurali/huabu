/** `scripts/build-info.mjs` 的类型声明：供两个 `vite.config.ts` 过 `tsc --noEmit`。 */

export interface BuildInfo {
  version: string
  revision: string | null
  built_at: string | null
  dirty: boolean | null
}

export interface ServerBuildMeta {
  revision: string | null
  built_at: string | null
  dirty: boolean | null
}

export declare const BUILD_INFO_KEYS: readonly string[]
export declare const SERVER_META_KEYS: readonly string[]

export declare function normalizeDirty(raw: string | undefined): boolean | undefined
export declare function normalizeRevision(raw: string | undefined): string | undefined
export declare function normalizeBuiltAt(raw: string | undefined, now: () => Date): string

export declare function defaultExec(args: string[], options: { cwd: string }): string
export declare function readGitIdentity(
  root: string,
  exec?: (args: string[], options: { cwd: string }) => string,
): { revision: string | null; dirty: boolean | null }

export declare function collectBuildInfo(options: {
  root: string
  version: string
  env?: Record<string, string | undefined>
  now?: () => Date
  exec?: (args: string[], options: { cwd: string }) => string
}): BuildInfo

export declare function collectServerBuildMeta(options?: {
  root: string
  env?: Record<string, string | undefined>
  now?: () => Date
  exec?: (args: string[], options: { cwd: string }) => string
}): ServerBuildMeta

export declare function serializeBuildInfo(build: BuildInfo): string
export declare function serializeServerBuildMeta(meta: ServerBuildMeta): string

export declare function buildInfoPlugin(build: BuildInfo): {
  name: string
  // 结构上要能落进 vite 的 PluginOption：this 用 unknown（比 PluginContext 更宽），
  // 参数用 rest unknown[]，只为了类型兼容，运行时行为见 .mjs。
  generateBundle: (this: unknown, ...args: unknown[]) => void
}
