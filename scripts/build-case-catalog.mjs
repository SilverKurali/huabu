#!/usr/bin/env node
/**
 * 把 LibTV 参考包的案例（作品参考）抓取结果编译成服务端只读目录（零依赖、确定性）。
 *
 * 为什么要在构建期做字段裁剪：原站每条案例都带着一堆**埋点与内部 id**
 * （`recommendOtherRes.utLogMap`、`ownerId`、`ownerUuid`、`auditBy`、`score`…）。
 * 这些东西既不该出现在客户端的响应里，也不该跟着仓库一起发出去——它们是原站的
 * 推荐权重和审计痕迹，留下来只是给人添麻烦。契约 §2 列了必须丢弃的字段清单，
 * 这里按**白名单**（只挑要的）而不是黑名单（删已知的）实现：原站哪天再加新埋点，
 * 白名单会自动把它挡在外面。
 *
 * 确定性：不写时间戳、不写绝对路径，`list` 按 id 升序、`tags` 按计数降序再按
 * 标签升序，同一输入两次运行的产物逐字节一致。
 *
 * 用法：`node scripts/build-case-catalog.mjs --source <dir> [--out <dir>]`（或环境变量 `HUABU_CASE_SOURCE`）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根（脚本在 `<root>/scripts/` 下）：默认路径都相对它解析，与 cwd 无关。 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const DEFAULT_SOURCE = process.env.HUABU_CASE_SOURCE || ''
const DEFAULT_OUT = path.join(REPO_ROOT, 'apps/server/app/data')

/** 产物里写的来源标识：固定字符串，不能是绝对路径（换机器就变成脏 diff）。 */
const SOURCE_LABEL = 'templates/project-templates.json'
const SCHEMA_VERSION = 1

function fail(message) {
  throw new Error(message)
}

function readJson(file, label) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (err) {
    fail(`${label} 读取失败（${file}）：${err.message}`)
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    fail(`${label} 不是合法 JSON（${file}）：${err.message}`)
  }
}

/** 非字符串统一成空串：产物里不允许出现 null，客户端少一层判空。 */
function text(value) {
  return typeof value === 'string' ? value : ''
}

/** 计数类字段：负数/非数字一律归零，保持 schema 稳定。 */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/**
 * 标签归一：原站是 `[{id, code, tagLabel, path, …}]` 的对象数组，这里只留
 * `tagLabel` 字符串，按原顺序去重（同一标签重复出现不该让卡片显示两遍）。
 */
function normalizeTags(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const tag of raw) {
    const label = typeof tag === 'object' && tag !== null ? text(tag.tagLabel) : ''
    if (label && !out.includes(label)) out.push(label)
  }
  return out
}

/** 确定性序列化：固定 2 空格缩进 + 结尾换行。 */
function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function parseArgs(argv) {
  const options = { source: DEFAULT_SOURCE ? path.resolve(DEFAULT_SOURCE) : '', out: DEFAULT_OUT }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = argv[i + 1]
    if (arg === '--source' || arg === '--out') {
      if (!value || value.startsWith('--')) fail(`${arg} 需要一个目录参数`)
      options[arg === '--source' ? 'source' : 'out'] = path.resolve(value)
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/build-case-catalog.mjs --source <目录> [--out <目录>]（或设置 HUABU_CASE_SOURCE）')
      process.exit(0)
    } else {
      fail(`未知参数：${arg}`)
    }
  }
  return options
}

function build({ source, out }) {
  if (!source) fail('未指定案例来源目录：请通过 --source <目录> 或环境变量 HUABU_CASE_SOURCE 提供')
  const metaFile = path.join(source, 'project-templates.json')
  const meta = readJson(metaFile, 'project-templates.json')
  if (!meta || !Array.isArray(meta.list)) fail(`${metaFile} 缺少 list 数组`)
  if (typeof meta.total === 'number' && meta.total !== meta.list.length) {
    fail(`project-templates.json 的 total(${meta.total}) 与 list 长度(${meta.list.length}) 不一致`)
  }

  const seen = new Set()
  const tagTotals = new Map()
  const items = []

  for (const raw of meta.list) {
    if (!raw || typeof raw !== 'object') fail('project-templates.json 的 list 里出现非对象条目')
    const id = text(raw.templateUuid).trim()
    if (!id) fail('project-templates.json 的 list 里出现没有 templateUuid 的条目')
    if (seen.has(id)) fail(`templateUuid 重复：${id}`)
    seen.add(id)

    const tags = normalizeTags(raw.tags)
    for (const label of tags) tagTotals.set(label, (tagTotals.get(label) ?? 0) + 1)

    items.push({
      id,
      name: text(raw.name),
      description: text(raw.description),
      cover_url: text(raw.coverUrl),
      final_output: text(raw.finalOutput),
      author: text(raw.nickname),
      like_count: count(raw.likeCount),
      tags,
      published_at: text(raw.publishAt),
    })
  }

  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  // 标签计数：计数降序、同计数按标签升序，前端标签栏顺序稳定且热门在前。
  const tags = [...tagTotals.entries()]
    .map(([label, total]) => ({ key: label, label, total }))
    .sort((a, b) => (b.total - a.total) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))

  const catalog = {
    schema_version: SCHEMA_VERSION,
    source: SOURCE_LABEL,
    total: items.length,
    tags,
    list: items,
  }

  fs.mkdirSync(out, { recursive: true })
  const catalogFile = path.join(out, 'case_catalog.json')
  writeJson(catalogFile, catalog)
  return { total: items.length, tags, catalogFile }
}

try {
  const options = parseArgs(process.argv.slice(2))
  const stats = build(options)
  const withTags = stats.tags.reduce((sum, t) => sum + t.total, 0)
  console.log(`案例目录：total=${stats.total}，标签种类=${stats.tags.length}，标签计数合计=${withTags}`)
  console.log(
    `标签前 10：${stats.tags
      .slice(0, 10)
      .map((t) => `${t.label}=${t.total}`)
      .join(' ')}`,
  )
  console.log(`输出：${stats.catalogFile}`)
} catch (err) {
  console.error(`[build-case-catalog] 失败：${err.message}`)
  process.exitCode = 1
}
