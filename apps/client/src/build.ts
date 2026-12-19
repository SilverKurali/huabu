/**
 * 客户端自己的构建身份。
 *
 * 值来自 `vite.config.ts` 的 `define`（构建期注入、编译进 bundle），
 * 运行时不查 git：仓库 HEAD 变了，已经打在包里的旧身份也不会跟着变。
 * 缺失信息一律显示"未知"，不用服务端 revision 或版本号冒充自己的。
 */
export interface BuildInfo {
  version: string
  revision: string | null
  built_at: string | null
  dirty: boolean | null
}

export const BUILD_INFO: BuildInfo = __BUILD_INFO__

/** commit 只显示 7 位；没有就明说未知，不拿别的值凑。 */
export function formatRevision(revision: string | null): string {
  if (!revision) return 'revision 未知'
  return revision.slice(0, 7)
}

export function dirtyLabel(dirty: boolean | null): string {
  if (dirty === true) return '本地改动'
  if (dirty === false) return '干净'
  return '未知'
}

/** 一行短标记：`版本 0.2.0 · 246d694`（本地改动追加说明）。 */
export function formatBuildShort(build: BuildInfo): string {
  const base = `版本 ${build.version} · ${formatRevision(build.revision)}`
  return build.dirty === true ? `${base} · 本地改动` : base
}

/** 悬浮详情：四个字段全摊开，未知就写未知。 */
export function formatBuildDetail(build: BuildInfo): string {
  return [
    `版本 ${build.version}`,
    `revision ${build.revision ?? '未知'}`,
    `构建时间 ${build.built_at ?? '未知'}`,
    `工作区 ${dirtyLabel(build.dirty)}`,
  ].join('\n')
}
