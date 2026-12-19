/**
 * 构建身份的唯一实现：把「这次构建到底是哪份代码」冻结进产物。
 *
 * 三条硬规则（改动前先读）：
 * 1. **只在构建期计算**。产物里的身份是编译进 bundle 的常量、或随镜像冻结的
 *    静态 JSON；运行时不查 git —— 否则源码目录 HEAD 一变，旧构建就会「变成」
 *    新身份，正是要消除的假象。
 * 2. **不知道就写未知**。无 `.git`、`git` 不可用、`git status` 失败一律 `null`，
 *    绝不拿运行时 HEAD、版本号或镜像 tag 顶替；显式给了 `HUABU_REVISION` 却
 *    没给 `HUABU_DIRTY` 时，dirty 只能是未知，不能顺手去读当前工作区。
 * 3. **非法输入在构建期报错**。写错的 revision/日期/dirty 会静默产出垃圾身份，
 *    所以这里直接抛错让构建失败，而不是降级成 null。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** 前端组件身份：版本来自各自的 package.json。 */
export const BUILD_INFO_KEYS = ['version', 'revision', 'built_at', 'dirty']
/**
 * 服务端身份**刻意不含 version**：服务端版本以代码常量 `app/version.py` 为源，
 * 这样任何构建参数都无法把三端「改成同一个号」冒充成同一次构建。
 */
export const SERVER_META_KEYS = ['revision', 'built_at', 'dirty']

const COMPONENT_PACKAGE = {
  client: 'apps/client/package.json',
  admin: 'apps/admin/package.json',
}

const REVISION = /^[0-9a-f]{7,40}$/
// 只接受「带明确 UTC 时区、秒精度」的一种写法：收窄契约换来可判定，
// 而不是把 2026-02-30 / 123 / 没时区的本地时间交给 Date.parse 各按各的规则猜。
const BUILT_AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/
// Date 能表示的区间（毫秒）：超出就是垃圾输入，不能悄悄给出 0122 年这种日期。
const MAX_EPOCH_MS = 253402300799000

function fail(message) {
  throw new Error(message)
}

function text(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

/** UTC ISO-8601，秒精度：同一秒内重建不产生不同字节。 */
function isoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * @param {string} value
 * @param {string} label 出现在报错里，便于构建机上定位是哪个变量写错了
 */
function parseRevision(value, label) {
  const lower = text(value).toLowerCase()
  if (!REVISION.test(lower)) {
    fail(`${label} 必须是 7-40 位十六进制 commit（实际：${JSON.stringify(value)}）`)
  }
  return lower
}

/** `''`/`undefined` = 未提供；只接受 1/true/0/false。 */
export function normalizeDirty(raw) {
  const value = text(raw)
  if (!value) return undefined
  const lower = value.toLowerCase()
  if (lower === '1' || lower === 'true') return true
  if (lower === '0' || lower === 'false') return false
  return fail(`HUABU_DIRTY 只接受 1/true/0/false（实际：${JSON.stringify(raw)}）`)
}

export function normalizeRevision(raw) {
  const value = text(raw)
  return value ? parseRevision(value, 'HUABU_REVISION') : undefined
}

/**
 * 严格校验 `YYYY-MM-DDTHH:mm:ssZ`。
 *
 * 为什么不用 `Date.parse`：它会把不存在的日期「进位」而不是报错
 * （`2026-02-30T00:00:00Z` 变成 3 月 2 日，`123` 变成 0122 年），
 * 于是错的构建时间被静默写进产物，反而比"未知"更难查。
 * 这里先按正则拆组件，再用 `Date.UTC` 组装并逐字段回读比对，
 * 日历上不存在的日期（含非法闰日、24 时、60 秒）一律报错。
 */
export function normalizeBuiltAt(raw, now) {
  const value = text(raw)
  if (!value) return isoSeconds(now())

  const match = BUILT_AT.exec(value)
  if (!match) {
    fail(
      `HUABU_BUILT_AT 只接受 YYYY-MM-DDTHH:mm:ssZ（UTC，必须带 Z 与时:分:秒；实际：${JSON.stringify(raw)}）`,
    )
  }
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
  const ms = Date.UTC(year, month - 1, day, hour, minute, second)
  const date = new Date(ms)
  const roundTrips =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  if (!roundTrips) {
    fail(`HUABU_BUILT_AT 不是日历上真实存在的时间（实际：${JSON.stringify(raw)}）`)
  }
  return isoSeconds(date)
}

function resolveBuiltAt(env, now) {
  const explicit = text(env.HUABU_BUILT_AT)
  if (explicit) return normalizeBuiltAt(explicit, now)
  const epoch = text(env.SOURCE_DATE_EPOCH)
  if (epoch) {
    if (!/^\d+$/.test(epoch)) {
      fail(`SOURCE_DATE_EPOCH 必须是整数秒（实际：${JSON.stringify(env.SOURCE_DATE_EPOCH)}）`)
    }
    const ms = Number(epoch) * 1000
    if (!Number.isSafeInteger(ms) || ms > MAX_EPOCH_MS) {
      fail(`SOURCE_DATE_EPOCH 超出可表示范围（实际：${JSON.stringify(env.SOURCE_DATE_EPOCH)}）`)
    }
    return isoSeconds(new Date(ms))
  }
  return normalizeBuiltAt('', now)
}

function realpath(target) {
  try {
    return fs.realpathSync.native(target)
  } catch {
    return null
  }
}

export function defaultExec(args, { cwd }) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/**
 * 仓库身份。**必须确认仓库根就是这个 root**：root 只是某个仓库的子目录时
 * （例如交付包里恰好躺在别人的仓库下），冒用上级仓库的 commit 比写未知更糟。
 */
export function readGitIdentity(root, exec = defaultExec) {
  let top
  try {
    top = text(exec(['rev-parse', '--show-toplevel'], { cwd: root }))
  } catch {
    return { revision: null, dirty: null }
  }
  const resolvedRoot = realpath(root)
  if (!top || !resolvedRoot || realpath(top) !== resolvedRoot) {
    return { revision: null, dirty: null }
  }

  let revision = null
  try {
    revision = parseRevision(exec(['rev-parse', 'HEAD'], { cwd: root }), 'git rev-parse HEAD')
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('git rev-parse HEAD')) throw error
    revision = null
  }

  let dirty = null
  try {
    dirty = text(exec(['status', '--porcelain'], { cwd: root })).length > 0
  } catch {
    dirty = null
  }

  return { revision, dirty }
}

/**
 * 前端组件身份。
 * @param {{root: string, version: string, env?: Record<string, string|undefined>,
 *          now?: () => Date, exec?: (args: string[], options: {cwd: string}) => string}} options
 */
export function collectBuildInfo({
  root,
  version,
  env = process.env,
  now = () => new Date(),
  exec = defaultExec,
} = {}) {
  const componentVersion = text(version)
  if (!componentVersion) fail('构建身份缺少组件版本号（version）')

  const envRevision = normalizeRevision(env.HUABU_REVISION)
  const envDirty = normalizeDirty(env.HUABU_DIRTY)
  const builtAt = resolveBuiltAt(env, now)

  let revision = envRevision ?? null
  let dirty = envDirty ?? null
  if (envRevision === undefined) {
    const git = readGitIdentity(root, exec)
    revision = git.revision
    // 只有「没显式给 dirty」时才允许看工作区；显式给了 revision 就代表
    // 这份身份不是当前工作区，读它只会拼出一个不相干的脏标记。
    if (envDirty === undefined) dirty = git.dirty
  }

  return Object.freeze({ version: componentVersion, revision, built_at: builtAt, dirty })
}

/** 服务端身份：不含 version（见 SERVER_META_KEYS 注释）。 */
export function collectServerBuildMeta({
  root,
  env = process.env,
  now = () => new Date(),
  exec = defaultExec,
} = {}) {
  const info = collectBuildInfo({ root, version: 'server', env, now, exec })
  return Object.freeze({
    revision: info.revision,
    built_at: info.built_at,
    dirty: info.dirty,
  })
}

/** 固定键序，避免同一份身份因序列化顺序不同而产生字节差异。 */
export function serializeBuildInfo(build) {
  return JSON.stringify({
    version: build.version,
    revision: build.revision,
    built_at: build.built_at,
    dirty: build.dirty,
  })
}

export function serializeServerBuildMeta(meta) {
  return JSON.stringify({
    revision: meta.revision,
    built_at: meta.built_at,
    dirty: meta.dirty,
  })
}

/**
 * 构建产物里同时落一份 `build-info.json`：内容就是注入 bundle 的那个常量本身，
 * 于是「页面/接口看到的值」和「curl 拿到的文件」能逐字节对上，不必拆 bundle。
 */
export function buildInfoPlugin(build) {
  const source = serializeBuildInfo(build)
  return {
    name: 'huabu:build-info',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'build-info.json', source })
    },
  }
}

function parseArgs(argv) {
  const args = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      fail(`参数 --${key} 缺少取值`)
    }
    args[key] = value
    index += 1
  }
  return args
}

function main(argv) {
  const args = parseArgs(argv)
  const component = args.component
  if (component !== 'client' && component !== 'admin' && component !== 'server') {
    fail('用法：build-info.mjs --component <client|admin|server> [--root <dir>] [--out <file>]')
  }
  const root = path.resolve(args.root ?? path.resolve(import.meta.dirname, '..'))

  let payload
  if (component === 'server') {
    payload = serializeServerBuildMeta(collectServerBuildMeta({ root }))
  } else {
    const packageFile = path.join(root, COMPONENT_PACKAGE[component])
    let version
    try {
      version = JSON.parse(fs.readFileSync(packageFile, 'utf8')).version
    } catch {
      fail(`读不到 ${COMPONENT_PACKAGE[component]}（--root 是否指到了正确的仓库？）`)
    }
    payload = serializeBuildInfo(collectBuildInfo({ root, version }))
  }

  if (args.out) {
    const target = path.resolve(args.out)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, payload)
  } else {
    process.stdout.write(`${payload}\n`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
