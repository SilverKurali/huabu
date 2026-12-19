/**
 * 管理后台自己的构建身份（与客户端同名工具各自一份，刻意不跨包耦合）。
 *
 * 值来自 `vite.config.ts` 的 `define`：构建期注入、编译进 bundle。
 * 后台被旧构建顶替时，页面上的 revision/built_at 就是最直接的证据。
 */
export interface BuildInfo {
  version: string
  revision: string | null
  built_at: string | null
  dirty: boolean | null
}

export const BUILD_INFO: BuildInfo = __BUILD_INFO__

export function formatRevision(revision: string | null): string {
  if (!revision) return 'revision 未知'
  return revision.slice(0, 7)
}

export function dirtyLabel(dirty: boolean | null): string {
  if (dirty === true) return '本地改动'
  if (dirty === false) return '干净'
  return '未知'
}

/** 头部短标记：`v0.1.0 · 246d694`（本地改动追加说明）。 */
export function formatBuildShortAdmin(build: BuildInfo): string {
  const base = `v${build.version} · ${formatRevision(build.revision)}`
  return build.dirty === true ? `${base} · 本地改动` : base
}

export function formatBuildDetail(build: BuildInfo): string {
  return [
    `版本 ${build.version}`,
    `revision ${build.revision ?? '未知'}`,
    `构建时间 ${build.built_at ?? '未知'}`,
    `工作区 ${dirtyLabel(build.dirty)}`,
  ].join('\n')
}
