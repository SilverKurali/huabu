#!/usr/bin/env node
/**
 * 把两个外部来源的技能素材编译成服务端只读目录（零依赖、确定性）。
 *
 * 为什么要有这一步：两个来源都是**外部素材快照**（LibTV 模板包 3.4MB 元数据 +
 * 1581 个详情文件；Toonflow 方法论包 34 篇 Markdown），服务端不能每次请求都去解
 * 一遍；而正文一页要几兆，绝不能塞进列表响应。所以拆成两个产物：
 *
 *   - `skill_catalog.json` 列表元数据（分类、排序键、正文长度），一次读进内存；
 *   - `skill_docs.jsonl`   正文，按 id 升序一行一条，只在取详情时按 id 查。
 *
 * 两个来源（`sources` 字段）：
 *   1. `liblib`   —— LibTV 参考包模板快照，一条模板 = 一条技能 = 一份正文；
 *   2. `toonflow` —— Toonflow 方法论技能包（MIT，Copyright (c) 2026 HBAI-Ltd），
 *      一篇 Markdown = 一条技能；其中 `workflow/SKILL.md` 按 A0–A12 阶段**自动**
 *      切成 13 条分条 + 1 条总览，避免单条正文动辄四万字。
 *
 * 三条硬规则（改动前先读）：
 * 1. **确定性**：不写时间戳、不写绝对路径、不依赖 `Object.keys` 之外的遍历顺序，
 *    同一输入两次运行必须逐字节一致（否则 git 每次都是脏的，diff 里全是噪音）；
 * 2. **分类单点**：契约 §3 的分类规则只在这个脚本里实现一次，Python 侧只读
 *    `category` 字段过滤，绝不二次推断（两处实现一定会漂）；
 * 3. **解析失败就失败**：JSON 结构不对、id 重复、快照字符串解析不了、来源目录
 *    不存在，一律非 0 退出并打印原因，绝不静默产出半份目录。
 *
 * 分类的向后兼容（重要）：LibTV 那 1581 条**只用** `BASE_CATEGORY_RULES`，
 * 规则表内容与顺序逐字冻结；Toonflow 那批走「人工类目表 + 扩展规则表」。
 * 因此新增类目在构造上不可能让老条目改类，改完可以用 git 里的旧产物逐条比对。
 *
 * 用法：`node scripts/build-skill-catalog.mjs [--source <dir>] --toonflow-source <dir> [--out <dir>]`
 * （也可通过环境变量 `HUABU_SKILL_SOURCE`、`HUABU_TOONFLOW_SOURCE` 指定）
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** 仓库根（脚本在 `<root>/scripts/` 下）：默认路径都相对它解析，与 cwd 无关。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..')

const DEFAULT_SOURCE = process.env.HUABU_SKILL_SOURCE || ''
export const DEFAULT_TOONFLOW_SOURCE = process.env.HUABU_TOONFLOW_SOURCE || ''
const DEFAULT_OUT = path.join(REPO_ROOT, 'apps/server/app/data')

/** 产物里写的来源标识：固定字符串，不能是绝对路径（换机器就变成脏 diff）。 */
const SOURCE_LABEL = 'templates/skill-templates.json'
const SCHEMA_VERSION = 1

/** 单条正文上限：契约 §1，超出截断并置 `doc_truncated`。 */
export const DOC_MAX_CHARS = 20000

/**
 * 两个来源的描述（写进产物顶层 `sources`）。
 *
 * `license` 只对 Toonflow 有值：上游 `LICENSE` 是 MIT，`Copyright (c) 2026 HBAI-Ltd`，
 * 归属必须随产物一起走，不能只留在本仓库的 git 历史里。
 */
export const SOURCES = [
  {
    id: 'liblib',
    label: 'LibTV 模板',
    kind: 'template',
    path: SOURCE_LABEL,
  },
  {
    id: 'toonflow',
    label: 'Toonflow 方法论',
    kind: 'methodology',
    path: 'Toonflow-app/packages/skills',
    license: {
      spdx: 'MIT',
      copyright: 'Copyright (c) 2026 HBAI-Ltd',
      upstream: 'https://github.com/HBAI-Ltd/Toonflow-app',
    },
  },
]

/**
 * LibTV 模板的分类规则（契约 §3）：**顺序敏感**，命中即止。
 *
 * ⚠️ 这张表对 1581 条老条目是**冻结**的：内容与顺序都不能动，否则老条目的
 * `category` 会漂移（前端标签栏的计数跟着变）。新增类目请加到下面的
 * `METHOD_CATEGORY_RULES`，那批规则只作用于 Toonflow 语料。
 *
 * 关键词含 `BGM` / `TVC` / `3D` 这类大写写法，匹配时统一转小写——
 * 数据里 `bgm`、`tvc`、`3d` 的小写写法同样普遍，区分大小写只会漏判。
 */
export const BASE_CATEGORY_RULES = [
  {
    key: 'audio',
    label: '音频与配音',
    keywords: ['音频', '配音', '音乐', '歌曲', '音色', '配乐', '口播', 'bgm', '播客', '词曲'],
  },
  { key: 'prompt', label: '提示词工程', keywords: ['提示词', 'prompt', '反向词', '咒语'] },
  { key: 'shot', label: '分镜与镜头', keywords: ['分镜', '镜头', '运镜', '升镜', '拉片', '分场', '景别'] },
  {
    key: 'script',
    label: '剧本创作',
    keywords: ['剧本', '脚本', '台词', '剧情', '故事', '短剧', '小说', '改编', '场次'],
  },
  { key: 'character', label: '角色与人物', keywords: ['角色', '人物', '定妆', '造型', '表情', '情绪', '脸'] },
  { key: 'commerce', label: '电商与广告', keywords: ['电商', '商品', '产品', '广告', 'tvc', '带货', '主图', '橱窗'] },
  {
    key: 'video',
    label: '视频与成片',
    keywords: ['视频', '成片', '短片', '剪辑', '片头', '转场', '合成', '动画', '剧场'],
  },
  {
    key: 'image',
    label: '图像与风格',
    keywords: ['图片', '图像', '插画', '风格', '画质', '摄影', '渲染', '3d', '写实', '二次元', '海报', '场景'],
  },
]

/**
 * Toonflow 语料新增的类目（导演 / 光影 / 叙事 / 资产 / 流程）。
 *
 * 只在 Toonflow 侧生效，两个用途：
 *   1. 兜底分类（`TOONFLOW_CATEGORY_BY_PATH` 没覆盖到的新上游文件）；
 *   2. 产物里 `categories` 骨架的标签文案。
 * 顺序在兜底分类时敏感，从「最具体的创作职能」排到「最泛的执行环节」。
 */
export const METHOD_CATEGORY_RULES = [
  { key: 'director', label: '导演与统筹', keywords: ['导演', '统筹', '分集规划'] },
  { key: 'lighting', label: '光影与色彩', keywords: ['光线', '光影', '色彩', '色调', '打光', '配色'] },
  { key: 'narrative', label: '叙事与结构', keywords: ['叙事', '骨架', '大纲', '改编', '类型'] },
  { key: 'asset', label: '资产与素材', keywords: ['资产', '素材', '道具'] },
  { key: 'prompt', label: '提示词工程', keywords: ['提示词', 'prompt'] },
  {
    key: 'pipeline',
    label: '流程与交付',
    keywords: ['流程', '画布', '交付', '状态', '迁移', '初始化', '归档', '验收'],
  },
]

/**
 * 产物里 `categories` 的顺序（前端标签栏就照这个顺序渲染）。
 *
 * 前 9 个 key 与顺序是契约 §3 的既有约定，一个都不能动；新增类目追加在后面，
 * 兜底类目 `other` 永远最后。
 */
const CATEGORY_RULES = [...BASE_CATEGORY_RULES, ...METHOD_CATEGORY_RULES]

/** 兜底分类：必须出现在产物里（前端标签栏要稳定），顺序即上表顺序。 */
const FALLBACK_CATEGORY = { key: 'other', label: '其他' }

/** `resultType` → 画布节点类型（契约 §3）。 */
const NODE_KIND_BY_RESULT_TYPE = { 1: 'text', 2: 'image', 3: 'video', 4: 'audio' }

/**
 * Toonflow 语料的人工类目表（键 = 相对 `packages/skills` 的 POSIX 路径）。
 *
 * 为什么是人工表而不是纯关键词：这批 34 篇是**受控语料**，每篇的职能是明确的
 * 策展决定（`shotCraft.md` 是镜头方法，`narrativeGenres.md` 是叙事类型），
 * 而它们的正文措辞彼此大量重叠（几乎每篇都提到「剧本」「画布」「资产」），
 * 纯关键词只会把 `imagePromptCraft.md` 判成资产类。表没覆盖到的**新增**上游
 * 文件走关键词兜底，不会掉进 `other` 黑洞。
 */
export const TOONFLOW_CATEGORY_BY_PATH = {
  'canvas/SKILL.md': 'pipeline',
  'canvas/references/videoProduction.md': 'video',
  'v118workflow/SKILL.md': 'pipeline',
  'v118workflow/references/adaptationStrategy.md': 'narrative',
  'v118workflow/references/baseAssets.md': 'asset',
  'v118workflow/references/canvasOperations.md': 'pipeline',
  'v118workflow/references/deriveAssets.md': 'asset',
  'v118workflow/references/directorPlan.md': 'director',
  'v118workflow/references/episodeScript.md': 'script',
  'v118workflow/references/generateAssets.md': 'asset',
  'v118workflow/references/projectSetup.md': 'pipeline',
  'v118workflow/references/sourceEvents.md': 'script',
  'v118workflow/references/sourceMap.md': 'pipeline',
  'v118workflow/references/storyboardImages.md': 'shot',
  'v118workflow/references/storyboardPanel.md': 'shot',
  'v118workflow/references/storyboardTable.md': 'shot',
  'v118workflow/references/storySkeleton.md': 'narrative',
  'v118workflow/references/videoProduction.md': 'video',
  'v118workflow/references/knowledge/assetDesign.md': 'asset',
  'v118workflow/references/knowledge/imagePromptCraft.md': 'prompt',
  'v118workflow/references/knowledge/narrativeGenres.md': 'narrative',
  'v118workflow/references/knowledge/scriptCraft.md': 'script',
  'v118workflow/references/knowledge/shotCraft.md': 'shot',
  'v118workflow/references/knowledge/videoPromptCraft.md': 'prompt',
  'v118workflow/references/knowledge/visualStyles.md': 'image',
  // 入口条（总览 + 路由表）用这篇的类目：它讲的是「怎么按创作问题路由到各阶段」，
  // 也就是整条流水线的入口，`pipeline` 与拆分前一致。
  'workflow/SKILL.md': 'pipeline',
  'workflow/references/assets.md': 'asset',
  'workflow/references/canvasExecution.md': 'pipeline',
  'workflow/references/methods/colorAndLight.md': 'lighting',
  'workflow/references/methods/screenAdaptation.md': 'script',
  'workflow/references/methods/storyDevelopment.md': 'narrative',
  'workflow/references/methods/visualDesign.md': 'image',
  'workflow/references/sourceAndScript.md': 'script',
  'workflow/references/stateAndDelivery.md': 'pipeline',
}

/**
 * `workflow/SKILL.md` 各阶段的类目（键 = 阶段号）。
 *
 * 阶段标题由源文件自己声明（`## A5. 站位…`），类目则是策展决定：A0 是输入判定、
 * A2/A3 是节拍与分段（分镜的上游）、A9 是提示词模板……阶段号对不上时走关键词兜底。
 * 入口条（总览 + 路由表）不走这张表，直接用 `TOONFLOW_CATEGORY_BY_PATH` 里的类目。
 */
const WORKFLOW_PART_CATEGORY = {
  A0: 'script',
  A1: 'asset',
  A2: 'shot',
  A3: 'shot',
  A4: 'asset',
  A5: 'shot',
  A6: 'character',
  A7: 'shot',
  A8: 'shot',
  A9: 'prompt',
  A10: 'shot',
  A11: 'shot',
  A12: 'pipeline',
}

/**
 * 超过这个长度就必须按标题拆条（§4.3：超 15,000 字的不许截断，要拆成多条）。
 *
 * 只对 Toonflow 语料生效：那边一篇 Markdown = 一份方法论，长就是长，拆开更好用。
 */
export const DOC_SPLIT_CHARS = 15000

/**
 * LibTV 侧的拆条触发线：**只有真会丢内容时才拆**。
 *
 * 那 1581 条「一条模板一份正文」是冻结契约（前端卡片、使用量统计都按模板算），
 * 所以 15,000–20,000 字的模板正文原样留着；只有超过 `DOC_MAX_CHARS`、不拆就会被
 * 截掉尾巴的，才按同一套机制拆成「总览 + 分条」，把内容留在目录里。
 */
export const LIBLIB_SPLIT_CHARS = DOC_MAX_CHARS

/**
 * 拆出来的单条正文**目标**上限：一节装得下就继续装下一节，装不下就换更深一层标题。
 *
 * 比 `DOC_MAX_CHARS` 小是为了留出归属头、分条索引与指路行的余量——这些是拼装时
 * 加的，不计入源正文长度。
 */
export const DOC_PART_MAX_CHARS = 12000

/** ATX 标题：`## 标题`（行尾的闭合 `###` 去掉），1–6 级都认。 */
const HEADING_RE = /^(#{1,6})[ \t]+(\S.*?)[ \t]*$/

/**
 * 「编号标题」= 分条的天然边界：`## A5. 站位` / `## 3. 执行流程` / `### 2 分段`。
 *
 * 只认**编号这个结构**，不认节名——上游把 `A5. 站位` 改叫别的，照样切得出来；
 * 新增一个 `A13.` 会自动多出一条。要求编号后面紧跟分隔符或空白，是为了别把
 * `### A1.1 输出语言`（子小节）当成 `A1` 的同级分条。
 */
const NUMBERED_HEADING_RE = /^(#{2,4})[ \t]+([A-Za-z]{0,2}\d+)(?:[.、:：][ \t]+|[ \t]+|$)(.*)$/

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

function nodeKindOf(resultType) {
  return NODE_KIND_BY_RESULT_TYPE[resultType] ?? 'text'
}

/** 拼接串里做一次小写归一即可，中文不受影响。 */
export function classify(parts, rules = BASE_CATEGORY_RULES) {
  const blob = parts.join('\n').toLowerCase()
  for (const rule of rules) {
    if (rule.keywords.some((word) => blob.includes(word))) return rule.key
  }
  return FALLBACK_CATEGORY.key
}

/** 按 `CATEGORY_RULES` 的顺序给出分类骨架（计数后填）。 */
export function categorySkeleton() {
  const skeleton = []
  const seen = new Set()
  for (const { key, label } of CATEGORY_RULES) {
    // `prompt` 在基础表与 Toonflow 表里各出现一次：产物里只能有一条，位置按先出现的算
    if (seen.has(key)) continue
    seen.add(key)
    skeleton.push({ key, label, total: 0 })
  }
  skeleton.push({ ...FALLBACK_CATEGORY, total: 0 })
  return skeleton
}

/**
 * 正文截断：按**码点**数长度、按码点切。
 *
 * `String.length` 是 UTF-16 单元数，emoji 这类代理对会被算成 2，于是 JS 的 20000
 * 与 Python 的 `len()` 对不上；`slice()` 还可能把代理对劈成两半，产出半个字符。
 * `[...content]` 一次得到码点数组。
 */
export function clampDoc(content) {
  const chars = [...content]
  if (chars.length > DOC_MAX_CHARS) {
    return { doc: chars.slice(0, DOC_MAX_CHARS).join(''), truncated: true, chars: DOC_MAX_CHARS }
  }
  return { doc: content, truncated: false, chars: chars.length }
}

/**
 * 取 `skillFiles` 里路径为 `SKILL.md` 的第一份。
 *
 * 优先级：根 `SKILL.md` 先；没有再退到子目录里的同名文件。只按数组顺序取
 * 「第一份」会踩到 `SKILL-rules.md` 排在前面这类情况，所以先精确匹配再放宽。
 */
function pickSkillDocFile(skillFiles) {
  const files = skillFiles.filter((f) => f && typeof f === 'object')
  const exact = files.find((f) => text(f.path) === 'SKILL.md')
  if (exact) return exact
  return files.find((f) => text(f.path).endsWith('/SKILL.md'))
}

/**
 * 正文来源：`data.skill.skillFiles`；为空时回退解析 `snapshotData`（JSON 字符串）。
 *
 * 返回**原始正文**（未截断）：调用方先判断要不要按标题拆条，拆不动的才交给
 * `clampDoc` 截断并标记。
 *
 * `snapshotData` 解析失败按解析异常处理（非 0 退出）：它只在 `skillFiles` 缺失时
 * 才被读到，读到了却坏了说明快照本身不完整，静默当"无正文"会把数据问题藏起来。
 */
function extractDoc(skill, id) {
  let files = Array.isArray(skill.skillFiles) ? skill.skillFiles : []
  if (!files.length && typeof skill.snapshotData === 'string' && skill.snapshotData.trim()) {
    let snapshot
    try {
      snapshot = JSON.parse(skill.snapshotData)
    } catch (err) {
      fail(`技能 ${id} 的 snapshotData 不是合法 JSON：${err.message}`)
    }
    files = Array.isArray(snapshot?.skillFiles) ? snapshot.skillFiles : []
  }
  const file = pickSkillDocFile(files)
  return file ? text(file.content) : ''
}

/** 确定性序列化：固定 2 空格缩进 + 结尾换行。 */
function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

// ---------------------------------------------------------------- Toonflow 来源

/** 递归收集 Markdown 相对路径，**显式按字符串升序**排序（不依赖文件系统顺序）。 */
export function listMarkdownFiles(dir, base = dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      listMarkdownFiles(full, base, out)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(path.relative(base, full).split(path.sep).join('/'))
    }
  }
  return out
}

/**
 * 拆 YAML frontmatter（只支持这批文件用到的两种写法：顶层 `key: value` 与
 * `metadata:` 下的两空格缩进子键）。
 *
 * 不引 YAML 依赖（本卡禁止新增依赖），也不需要通用解析：解析不出来的键直接忽略，
 * 缺 frontmatter 的文件返回空 meta，正文原样保留——**任何情况都不丢正文**。
 */
export function parseFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(raw)
  if (!match) return { meta: {}, body: raw }
  const meta = {}
  let section = ''
  for (const line of match[1].split('\n')) {
    const kv = /^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!kv) continue
    const [, indent, key, rawValue] = kv
    const value = rawValue.trim().replace(/^["']|["']$/g, '')
    if (indent) {
      if (section) meta[`${section}.${key}`] = value
    } else if (value) {
      meta[key] = value
    } else {
      section = key
    }
  }
  return { meta, body: raw.slice(match[0].length).replace(/^\s*\n/, '') }
}

/** 正文里第一个一级标题（`# xxx`）的文字；没有就返回空串。 */
function firstHeading(body) {
  const match = /^#[ \t]+(.+)$/m.exec(body)
  return match ? match[1].trim() : ''
}

/**
 * 正文里第一段正文（跳过标题、表格、引用、列表与代码块围栏）。
 *
 * 用来给没有 frontmatter 的 reference 文件补 `description`/`scenario`：这批文件
 * 的开篇一句就是「这个文件什么时候用」，正是场景描述。
 */
function firstParagraph(body, limit = 200) {
  const lines = body.split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/^(#{1,6}\s|\||>|```|-{2,}|={2,})/.test(trimmed)) continue
    if (/^([-*+]\s|\d+[.)]\s)/.test(trimmed)) continue
    const chars = [...trimmed]
    return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : trimmed
  }
  return ''
}

/**
 * 检索词：把正文的**结构**（各级标题、加粗小标题）压成 `keywords` 数组。
 *
 * 为什么需要它：服务端 `search()` 只匹配 `name`/`description`/`scenario`/`keywords`，
 * **从不碰正文**；而 Toonflow 这批方法论的术语（轴线、越轴、时长预算、跨段连续性…）
 * 几乎只出现在正文与子标题里，正文又只在详情页给人看。不把术语落进 `keywords`，
 * 这些条目在检索里等于不存在——实测「轴线」原本 0 命中，正文里却写了整整一节。
 *
 * 只抽**结构**（`#` 标题、`**加粗**`），不手写节名：上游改文案自动跟着变。
 * `aliases` 是给「用户怎么说 vs 文档怎么写」对不上的词留的人工口子（如「180度」
 * 正文写作 `180°`），只做检索别名，不进正文。
 *
 * 返回**字符串数组**，不拼进 `description`：检索词是机器产物，`description` 是给人
 * 读的文案，混在一起会把「检索词：站位、轴线、180度…」这种一串词漏到详情页上。
 */
function searchKeywords(source, aliases = [], limit = 24) {
  const tokens = []
  const push = (token) => {
    const clean = token
      .replace(/\*\*/g, '')
      .replace(/^[#>`*\s]+/, '')
      .replace(/[：:。，,；;、\s]+$/, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (clean.length < 2 || clean.length > 24) return
    // 整句不是术语：带句读的加粗句（「禁止的是：用上一段的尾帧画面…」）只会污染检索词
    if (/[。，；]/.test(clean)) return
    if (!tokens.includes(clean)) tokens.push(clean)
  }
  // 先放人工别名：用户怎么说优先，别被标题挤掉
  for (const alias of aliases) push(alias)
  for (const line of source.split('\n')) {
    const heading = HEADING_RE.exec(line)
    if (heading) {
      push(heading[2])
      continue
    }
    for (const bold of line.matchAll(/\*\*([^*]{2,24})\*\*/g)) push(bold[1])
  }
  return tokens.slice(0, limit)
}

/**
 * 用户口语 → 文档用词的检索别名（按 `part` token 挂，只影响 `description`）。
 *
 * 表格驱动而不是往正文里塞词：正文是给人看的原文，一个字都不改。
 */
const TOONFLOW_PART_ALIASES = {
  A3: ['秒数', '几秒', '时长预算'],
  A5: ['180度', '越轴', '反打', '机位轴线', '走位', '站位调度'],
  A7: ['转场', '硬切', '跳切', '动作衔接'],
  A8: ['穿帮', '前后不一致'],
  A9: ['提示词模板'],
}

/** 码点长度：与 Python 的 `len()` 对齐（`String.length` 会把 emoji 算成 2）。 */
function charLen(value) {
  return [...value].length
}

/** 标题行 → 级别；不是标题返回 0（缩进 4 空格的就是代码块了，别当标题）。 */
function headingLevelOf(line) {
  const match = HEADING_RE.exec(line)
  return match ? match[1].length : 0
}

/**
 * 按标题层级把一个 Markdown 文件切成「分条」。
 *
 * 切法**完全由文件自己的标题结构决定**，不登记任何节名：上游改标题文案、加阶段、
 * 换编号体系都不用动脚本。
 *
 * 1. `mode: 'numbered'` —— 有一串「编号标题」（`## A0.` / `## 1.` / `### 2 分段`）时
 *    一节一条，编号直接当 `part`（`A0`、`p1`…）。
 * 2. `mode: 'chunked'` —— 没有编号时按某一层标题切节，再把相邻小节**装箱**到
 *    `maxPartChars` 以内（一份长文档 → `p1`/`p2`/…）。某一节自己就超字数时不再细分，
 *    让它独占一条：宁可一条略胖，也不把一节正文劈成两半。
 *
 * 两种策略都要求每条分条 ≤ `maxPartChars`、剩余部分（`rest`：总览、路由表、夹在
 * 中间的非编号小节）也塞得下；都不满足就返回 `null`，由调用方退回「整篇一条 + 截断
 * 标记」——**宁可标记截断，也不丢正文**。
 */
export function splitMarkdown(content, options = {}) {
  const maxPart = options.maxPartChars ?? DOC_PART_MAX_CHARS
  const maxDoc = options.maxDocChars ?? DOC_MAX_CHARS
  // 入口条（总览 + 路由表 + 夹在中间的非编号小节）允许比普通分条长——它本身就是
  // 「从哪个问题进哪个阶段」的索引，再拆就没法当入口用了。但不能顶到硬上限：
  // 拼装时还要给它加归属头与分条索引表。
  const restLimit = maxDoc - 2000
  const lines = content.split('\n')
  const levels = lines.map(headingLevelOf)
  const marks = []
  for (let i = 0; i < lines.length; i += 1) {
    if (!levels[i]) continue
    const heading = HEADING_RE.exec(lines[i])
    const numbered = NUMBERED_HEADING_RE.exec(lines[i])
    // 编号已经单独进 `token`（= 分条号），标题里就不重复带 `A5.` 了
    const raw = numbered ? numbered[3] : heading[2]
    marks.push({
      line: i,
      level: levels[i],
      title: raw.replace(/[ \t]+#+$/, '').trim(),
      token: numbered ? numbered[2] : '',
    })
  }

  /** 第 k 个标题起头、到下一个「同级或更高级」标题前收尾的区块。 */
  const blockAt = (k) => {
    const start = marks[k].line
    let end = lines.length
    for (let i = start + 1; i < lines.length; i += 1) {
      if (levels[i] && levels[i] <= marks[k].level) {
        end = i
        break
      }
    }
    return { mark: marks[k], start, end, body: lines.slice(start, end).join('\n') }
  }

  /** 没被任何分条带走的行，按原顺序拼回去。 */
  const restOf = (ranges) => {
    const consumed = new Set()
    for (const [start, end] of ranges) {
      for (let i = start; i < end; i += 1) consumed.add(i)
    }
    return lines.filter((_, i) => !consumed.has(i)).join('\n')
  }

  // 策略一：编号标题序列，一节一条（`## A5.` 这类阶段标记优先用这一条，结构最干净）
  for (const level of [2, 3, 4]) {
    const indices = marks.map((mark, k) => (mark.level === level && mark.token ? k : -1)).filter((k) => k >= 0)
    if (indices.length < 2) continue
    const blocks = indices.map(blockAt)
    const tokens = blocks.map((block) => block.mark.token.toLowerCase())
    // 编号重复说明这一层不是分条边界（比如 `### 1 步骤` 在每个 `##` 下都重来一遍）
    if (new Set(tokens).size !== tokens.length) continue
    if (blocks.some((block) => charLen(block.body) > maxPart)) continue
    const rest = restOf(blocks.map((block) => [block.start, block.end]))
    if (charLen(rest) > restLimit) continue
    return {
      mode: 'numbered',
      level,
      parts: blocks.map((block) => ({ part: block.mark.token, title: block.mark.title, body: block.body })),
      rest,
    }
  }

  // 策略二：按某一层标题切节，相邻节装箱（从浅到深试，浅的优先，标题更少丢）
  for (const level of [2, 3, 4]) {
    const blocks = marks.map((mark, k) => (mark.level === level ? k : -1)).filter((k) => k >= 0).map(blockAt)
    if (blocks.length < 2) continue
    // 单节就超硬上限：这一层切不开，换更深一层只会更碎，一样切不开
    if (blocks.some((block) => charLen(block.body) > maxDoc)) continue
    const chunks = []
    let current = null
    for (const block of blocks) {
      const size = charLen(block.body)
      if (current && charLen(current.body) + size + 1 <= maxPart) {
        current.body += `\n${block.body}`
        current.end = block.end
        current.titles.push(block.mark.title)
        continue
      }
      current = { start: block.start, end: block.end, body: block.body, titles: [block.mark.title] }
      chunks.push(current)
    }
    if (chunks.length < 2) continue
    const rest = restOf(chunks.map((chunk) => [chunk.start, chunk.end]))
    if (charLen(rest) > restLimit) continue
    return {
      mode: 'chunked',
      level,
      parts: chunks.map((chunk, i) => ({
        part: `p${i + 1}`,
        // 装了几节就把首末标题都写上，详情页一眼能看出这条覆盖到哪
        title:
          chunk.titles.length > 1 ? `${chunk.titles[0]} … ${chunk.titles[chunk.titles.length - 1]}` : chunk.titles[0],
        body: chunk.body,
      })),
      rest,
    }
  }

  return null
}

/**
 * 把 `splitMarkdown` 的结果拼成「入口条正文 + 各分条正文」。
 *
 * 入口条 = 没被切走的那部分原文（总览、路由表、夹在中间的非编号小节）+ 分条索引表；
 * 分条正文保留原文，只在头尾加归属行、指路行与分隔线——**分条正文一个字都不删**。
 *
 * - `header(extra)`：正文顶部的来源/归属行（两个来源写法不同）
 * - `pointer`：指路文案里的名词（`总览与路由表` / `总览与分条索引`）
 * - `label`：末尾那句「本条为 X 的分条」里的 X
 */
function assembleSplit(baseId, split, { header, pointer, label }) {
  const partId = (part) => `${baseId}-${part.part.toLowerCase()}`
  const rows = split.parts.map((part) => `| \`${partId(part)}\` | ${part.part} | ${part.title} |`).join('\n')
  const first = split.parts[0].part
  const last = split.parts[split.parts.length - 1].part
  const parentDoc = [
    header('· 总览与分条索引'),
    '',
    trimTrailingRule(split.rest).trim(),
    '',
    '---',
    '',
    `## 分条索引（${first}–${last}）`,
    '',
    '本条目是入口：原文里不属于任何分条的部分（含路由表）都在这里，各分条正文单独成条。',
    '',
    '| 条目 id | 分条 | 标题 |',
    '|---|---|---|',
    rows,
    '',
  ].join('\n')
  const parts = split.parts.map((part, index) => ({
    id: partId(part),
    part: part.part,
    title: part.title,
    body: part.body,
    doc: [
      header(`· ${part.part} 分条（${index + 1}/${split.parts.length}）`),
      `> ${pointer}见 \`${baseId}\``,
      '',
      trimTrailingRule(part.body).trimEnd(),
      '',
      '---',
      '',
      `（本条为 ${label} 的 ${part.part} 分条：${part.title}；同源其余分条见 \`${baseId}\` 的分条索引。）`,
      '',
    ].join('\n'),
  }))
  return { parentDoc, parts }
}

/**
 * 去掉正文末尾多余的水平分隔线。
 *
 * 源文件用 `---` 分隔阶段，按标题切分时那根线会落进**上一段**的尾部；拼装分条时
 * 我们自己在末尾补一根分隔线，不去掉就成了连着的两根。
 */
function trimTrailingRule(body) {
  return body.replace(/(\s*\n)?(?:[ \t]*(?:-{3,}|={3,})[ \t]*\n?)+\s*$/, '')
}

/** Toonflow 正文的归属头：MIT 版权随正文一起走，详情页直接可见。 */
function attributionHeader(relPath, extra) {
  const lines = [
    `> 来源：Toonflow 方法论技能包 · \`${relPath}\`${extra ? ` ${extra}` : ''}`,
    '> 上游 https://github.com/HBAI-Ltd/Toonflow-app · MIT License · Copyright (c) 2026 HBAI-Ltd',
  ]
  return lines.join('\n')
}

/** 路径 → 稳定 id 片段：`workflow/references/methods/colorAndLight.md` → `workflow-references-methods-colorandlight`。 */
export function slugOf(relPath) {
  return relPath
    .replace(/\.md$/, '')
    .split('/')
    .join('-')
    .toLowerCase()
}

/**
 * 把 Toonflow 的 Markdown 目录编译成条目 + 正文。
 *
 * 粒度：**一篇一条**（与 LibTV 侧「一条模板一份正文」同构）。超过 `DOC_SPLIT_CHARS`
 * 的按标题自动拆分：入口条（总览 + 路由表）单独一条，各分条各一条，分条带
 * `parent` 指回入口条、`part` 标分条号；拆不出来就整篇入一条并标记截断。
 */
function collectToonflowSource(dir) {
  if (!fs.existsSync(dir)) {
    fail(`Toonflow 来源目录不存在：${dir}（可用 --toonflow-source 指定）`)
  }
  const files = listMarkdownFiles(dir)
  if (!files.length) fail(`Toonflow 来源目录里没有 Markdown：${dir}`)

  const items = []
  const docs = []
  let truncated = 0

  /** 落一条条目 + 正文；正文超 `DOC_MAX_CHARS` 才截断（拆条正常已经避开了）。 */
  const push = (item, doc) => {
    const clamped = clampDoc(doc)
    if (clamped.truncated) truncated += 1
    items.push({ id: item.id, ...item, has_doc: clamped.doc.length > 0, doc_chars: clamped.chars })
    if (clamped.doc.length > 0) docs.push({ id: item.id, doc: clamped.doc, truncated: clamped.truncated })
  }

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(dir, relPath), 'utf8')
    const { meta, body } = parseFrontmatter(raw)
    const baseId = `toonflow-${slugOf(relPath)}`
    const name = text(meta['metadata.displayName']) || text(meta.displayName) || firstHeading(body) || slugOf(relPath)
    const description = text(meta.description) || firstParagraph(body)
    const version = text(meta['metadata.version']) || text(meta.version)
    const author = text(meta['metadata.author']) || 'Toonflow'
    const categoryByPath = TOONFLOW_CATEGORY_BY_PATH[relPath]
    const fallbackCategory = () =>
      categoryByPath ?? classify([name, description, relPath], [...METHOD_CATEGORY_RULES, ...BASE_CATEGORY_RULES])
    const base = {
      name,
      description,
      version,
      result_type: 0,
      node_kind: nodeKindOf(0),
      scenario: '',
      input_spec: '',
      output_spec: '',
      eval_result: '',
      cover_url: '',
      author,
      like_count: 0,
      use_pv: 0,
      source: 'toonflow',
      source_path: relPath,
      // 检索词（`search()` 会一起匹配）；`description` 是给人读的文案，保持干净
      keywords: [],
    }
    const split = charLen(body) > DOC_SPLIT_CHARS ? splitMarkdown(body) : null

    if (!split) {
      // 不超长，或超长但切不出来：整篇入一条（超长按既有规则截断并标记）
      push(
        {
          ...base,
          id: baseId,
          description,
          keywords: searchKeywords(body),
          category: fallbackCategory(),
          scenario: text(meta.description) ? firstParagraph(body) : '',
        },
        `${attributionHeader(relPath)}\n\n${trimTrailingRule(body).trimEnd()}`,
      )
      continue
    }

    // 拆得动：入口条（总览 + 路由表）单独一条，各分条各一条，并互相指路
    const { parentDoc, parts } = assembleSplit(baseId, split, {
      header: (extra) => attributionHeader(relPath, extra),
      pointer: '总览与路由表',
      label: `\`${relPath}\``,
    })
    // 入口条额外带上 13 个分条标题：搜「站位」时父卡自己也命中，前端折叠才有父卡可落
    // 口语别名（全表）也挂在入口条上：搜「轴线」这种正文词时父卡同样命中，
    // 前端才能「落到父卡 + 高亮 A5」，而不是只飘出一条分条卡
    const parentAliases = [
      ...new Set(Object.values(TOONFLOW_PART_ALIASES).flat()),
      ...split.parts.flatMap((part) => [
        part.part,
        part.title.replace(/（[^）]*）/g, '').trim(),
      ]),
    ]
    push(
      {
        ...base,
        id: baseId,
        description,
        keywords: searchKeywords('', parentAliases, 40),
        category: fallbackCategory(),
        scenario: firstParagraph(split.rest),
      },
      parentDoc,
    )

    for (const [index, part] of parts.entries()) {
      const partDescription = firstParagraph(part.body) || description
      const category =
        WORKFLOW_PART_CATEGORY[part.part] ??
        classify([part.title, partDescription], [...METHOD_CATEGORY_RULES, ...BASE_CATEGORY_RULES])
      push(
        {
          ...base,
          id: part.id,
          name: `${part.part} ${part.title}`.trim(),
          description: partDescription,
          keywords: searchKeywords(
            `${part.title}\n${part.body}`,
            TOONFLOW_PART_ALIASES[part.part] ?? [],
          ),
          category,
          scenario: `Toonflow 制作流程 ${part.part} 分条（${index + 1}/${parts.length}）：${part.title}`,
          part: part.part,
          parent: baseId,
        },
        part.doc,
      )
    }
  }

  return { items, docs, truncated }
}

// ---------------------------------------------------------------- LibTV 来源

/** 编译 LibTV 模板快照（1581 条元数据 + 详情正文）。 */
function collectLiblibSource(source) {
  const metaFile = path.join(source, 'skill-templates.json')
  const meta = readJson(metaFile, 'skill-templates.json')
  if (!meta || !Array.isArray(meta.list)) fail(`${metaFile} 缺少 list 数组`)
  if (typeof meta.total === 'number' && meta.total !== meta.list.length) {
    fail(`skill-templates.json 的 total(${meta.total}) 与 list 长度(${meta.list.length}) 不一致`)
  }

  const detailsDir = path.join(source, 'details')
  const seen = new Set()
  const items = []
  const docs = []
  let truncated = 0

  /**
   * 落一条条目 + 正文。
   *
   * `doc_chars` 存的是**实际写入 docs 的码点数**（截断后的），这样它与 jsonl 里那一行
   * 的 `len(doc)` 永远对得上；是否被截断由 `doc_truncated` 单独表达。
   */
  const push = (item, doc) => {
    const clamped = clampDoc(doc)
    if (clamped.truncated) truncated += 1
    items.push({ id: item.id, ...item, has_doc: clamped.doc.length > 0, doc_chars: clamped.chars })
    if (clamped.doc.length > 0) docs.push({ id: item.id, doc: clamped.doc, truncated: clamped.truncated })
  }

  for (const raw of meta.list) {
    if (!raw || typeof raw !== 'object') fail('skill-templates.json 的 list 里出现非对象条目')
    const id = text(raw.templateUuid).trim()
    if (!id) fail('skill-templates.json 的 list 里出现没有 templateUuid 的条目')
    if (seen.has(id)) fail(`templateUuid 重复：${id}`)
    seen.add(id)

    const detailFile = path.join(detailsDir, `${id}.json`)
    let skill = {}
    if (fs.existsSync(detailFile)) {
      const detail = readJson(detailFile, `details/${id}.json`)
      const picked = detail?.data?.skill
      if (!picked || typeof picked !== 'object') fail(`details/${id}.json 缺少 data.skill`)
      skill = picked
    }
    // 详情缺失按"无正文"处理（列表元数据仍完整），但同一个 id 的详情结构不对要报错——
    // 那是数据管道坏了，不是"这条没有正文"。
    const content = extractDoc(skill, id)

    const name = text(raw.name)
    const description = text(raw.description)
    const scenario = text(raw.useScenario)
    // ⚠️ 老条目只用基础规则表：新增类目不许碰这 1581 条的既有分类
    const category = classify([name, description, scenario], BASE_CATEGORY_RULES)
    const base = {
      name,
      description,
      version: text(raw.version),
      result_type: typeof raw.resultType === 'number' ? raw.resultType : 0,
      node_kind: nodeKindOf(raw.resultType),
      category,
      scenario,
      input_spec: text(raw.inputType),
      output_spec: text(raw.outputContent),
      eval_result: text(raw.evalResult),
      cover_url: text(raw.coverUrl),
      author: text(raw.ownerName) || text(raw.nickname),
      like_count: count(raw.likeCount),
      use_pv: count(raw.usePv),
      source: 'liblib',
      // 不变式：LibTV 这批**不加检索词**，`search()` 扩面后它们的命中与顺序必须不变
      keywords: [],
    }

    // 只有超过 `DOC_MAX_CHARS`、不拆就会把尾巴截掉的正文才拆条。「一条模板一份正文」
    // 是冻结契约，所以 15,000–20,000 字的模板原样一条；拆出来的父条与各分条
    // **共用模板自己的类目**，老 1581 条的 `category` 因此一个都不动。
    const split = charLen(content) > LIBLIB_SPLIT_CHARS ? splitMarkdown(content) : null
    if (!split) {
      push({ ...base, id }, content)
      continue
    }
    const { parentDoc, parts } = assembleSplit(id, split, {
      header: (extra) => `> 来源：LibTV 技能模板 \`${id}\`${extra}`,
      pointer: '总览与分条索引',
      label: `模板 \`${id}\``,
    })
    push({ ...base, id }, parentDoc)
    for (const part of parts) {
      push(
        {
          ...base,
          id: part.id,
          name: [name, part.part, part.title].filter(Boolean).join(' · '),
          description: firstParagraph(part.body) || description,
          scenario: scenario ? `${scenario}｜分条 ${part.part}：${part.title}` : `分条 ${part.part}：${part.title}`,
          part: part.part,
          parent: id,
        },
        part.doc,
      )
    }
  }

  return { items, docs, truncated }
}

// ---------------------------------------------------------------- 汇总与写出

function parseArgs(argv) {
  const options = {
    source: DEFAULT_SOURCE ? path.resolve(DEFAULT_SOURCE) : '',
    toonflowSource: DEFAULT_TOONFLOW_SOURCE ? path.resolve(DEFAULT_TOONFLOW_SOURCE) : '',
    out: DEFAULT_OUT,
  }
  const KEYS = { '--source': 'source', '--toonflow-source': 'toonflowSource', '--out': 'out' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = argv[i + 1]
    if (KEYS[arg]) {
      if (!value || value.startsWith('--')) fail(`${arg} 需要一个目录参数`)
      options[KEYS[arg]] = path.resolve(value)
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法：node scripts/build-skill-catalog.mjs [--source <目录>] --toonflow-source <目录> [--out <目录>]（或设置 HUABU_SKILL_SOURCE / HUABU_TOONFLOW_SOURCE）',
      )
      process.exit(0)
    } else {
      fail(`未知参数：${arg}`)
    }
  }
  return options
}

export function build({ source, toonflowSource, out }) {
  if (!toonflowSource) {
    fail('Toonflow 来源目录未指定：请通过 --toonflow-source <目录> 或环境变量 HUABU_TOONFLOW_SOURCE 提供')
  }
  const hasTemplateSource = Boolean(source)
  const liblib = hasTemplateSource ? collectLiblibSource(source) : { items: [], docs: [], truncated: 0 }
  const toonflow = collectToonflowSource(toonflowSource)

  const items = [...liblib.items, ...toonflow.items]
  const docs = [...liblib.docs, ...toonflow.docs]

  const categories = categorySkeleton()
  const byCategory = new Map(categories.map((c) => [c.key, c]))
  for (const item of items) {
    const bucket = byCategory.get(item.category)
    if (!bucket) fail(`未知分类 ${item.category}（条目 ${item.id}）`)
    // 分条也算进分类计数：`categories` 描述的是**产物里的条目分布**，与 `total`
    // 同一口径（两端相加必须等于 `list.length`）。前端把分条折进父条目渲染，是
    // 前端的事；这里少算 33 条会让 `sum(categories)` 与 `total` 对不上。
    bucket.total += 1
  }

  const seen = new Set()
  for (const item of items) {
    if (seen.has(item.id)) fail(`id 重复：${item.id}`)
    seen.add(item.id)
  }

  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  docs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const activeSources = hasTemplateSource ? SOURCES : SOURCES.filter((s) => s.id === 'toonflow')
  const catalog = {
    schema_version: SCHEMA_VERSION,
    // 保留旧的顶层 `source`（老客户端会读它），来源详情在 `sources` 里
    source: hasTemplateSource ? SOURCE_LABEL : 'Toonflow-app/packages/skills',
    sources: activeSources,
    total: items.length,
    categories,
    list: items,
  }

  fs.mkdirSync(out, { recursive: true })
  const catalogFile = path.join(out, 'skill_catalog.json')
  const docsFile = path.join(out, 'skill_docs.jsonl')
  writeJson(catalogFile, catalog)
  // jsonl 手写：一行一条，`JSON.stringify` 会把正文里的换行转义成 `\n`，不会串行。
  fs.writeFileSync(docsFile, docs.map((d) => JSON.stringify(d)).join('\n') + '\n', 'utf8')

  const docChars = items.reduce((sum, item) => sum + item.doc_chars, 0)
  return {
    total: items.length,
    hasDoc: docs.length,
    truncated: liblib.truncated + toonflow.truncated,
    docChars,
    categories,
    sources: [
      { id: 'liblib', total: liblib.items.length, hasDoc: liblib.docs.length, truncated: liblib.truncated },
      { id: 'toonflow', total: toonflow.items.length, hasDoc: toonflow.docs.length, truncated: toonflow.truncated },
    ],
    catalogFile,
    docsFile,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const stats = build(options)
    console.log(`技能目录：total=${stats.total}，有正文=${stats.hasDoc}，截断=${stats.truncated}`)
    console.log(
      `来源计数：${stats.sources
        .map((s) => `${s.id}=${s.total}(正文 ${s.hasDoc}，截断 ${s.truncated})`)
        .join(' ')}`,
    )
    console.log(
      `分类计数：${stats.categories.map((c) => `${c.key}=${c.total}`).join(' ')}` +
        `（合计 ${stats.categories.reduce((s, c) => s + c.total, 0)}）`,
    )
    console.log(`正文总量：${stats.docChars} 字符`)
    console.log(`输出：${stats.catalogFile}`)
    console.log(`输出：${stats.docsFile}`)
  } catch (err) {
    console.error(`[build-skill-catalog] 失败：${err.message}`)
    process.exitCode = 1
  }
}
