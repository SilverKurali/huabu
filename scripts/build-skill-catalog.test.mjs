import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  BASE_CATEGORY_RULES,
  DEFAULT_TOONFLOW_SOURCE,
  DOC_MAX_CHARS,
  DOC_PART_MAX_CHARS,
  DOC_SPLIT_CHARS,
  LIBLIB_SPLIT_CHARS,
  METHOD_CATEGORY_RULES,
  SOURCES,
  TOONFLOW_CATEGORY_BY_PATH,
  build,
  categorySkeleton,
  clampDoc,
  classify,
  listMarkdownFiles,
  parseFrontmatter,
  slugOf,
  splitMarkdown,
} from './build-skill-catalog.mjs'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')

/** 造一个临时目录，测试结束由操作系统回收（不写仓库工作树）。 */
function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `skillcat-${tag}-`))
}

/**
 * LibTV 侧的最小快照夹具：`skill-templates.json` + `details/<uuid>.json`。
 *
 * 正文写在 `data.skill.skillFiles[0].content` 里，与真实快照同构；`resultType`
 * 用来覆盖 `node_kind` 映射，`useScenario` 用来覆盖分类关键词命中。
 */
function makeLiblibSource(dir, skills) {
  fs.mkdirSync(path.join(dir, 'details'), { recursive: true })
  const list = skills.map((skill) => ({
    templateUuid: skill.id,
    name: skill.name,
    description: skill.description ?? '',
    useScenario: skill.useScenario ?? '',
    version: skill.version ?? '1.0.0',
    resultType: skill.resultType ?? 3,
    inputType: skill.inputType ?? '',
    outputContent: skill.outputContent ?? '',
    evalResult: '',
    coverUrl: '',
    ownerName: skill.ownerName ?? 'tester',
    likeCount: skill.likeCount ?? 0,
    usePv: skill.usePv ?? 0,
  }))
  fs.writeFileSync(path.join(dir, 'skill-templates.json'), JSON.stringify({ total: list.length, list }), 'utf8')
  for (const skill of skills) {
    const detail = {
      data: { skill: { skillFiles: [{ path: 'SKILL.md', content: skill.doc ?? `# ${skill.name}\n\n正文` }] } },
    }
    fs.writeFileSync(path.join(dir, 'details', `${skill.id}.json`), JSON.stringify(detail), 'utf8')
  }
  return dir
}

/** Toonflow 侧的最小语料夹具：按 `files`（相对路径 → 内容）落盘。 */
function makeToonflowSource(dir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  return dir
}

const WORKFLOW_FIXTURE = [
  '---',
  'name: workflow',
  'description: 画布制作工作流的测试夹具描述。',
  'metadata:',
  '  version: 9.9.9',
  '  displayName: 测试工作流',
  '---',
  '',
  '# 测试工作流',
  '',
  '这是总览段：从用户已有内容接续，把成果放到当前项目。',
  '',
  '## 从哪里开始',
  '',
  '先判断本次交付与已有资料。',
  '',
  '---',
  '',
  '## A0. 输入判定',
  '',
  'A0 正文：判断输入类型。',
  '',
  '---',
  '',
  '## A1. 资产命名',
  '',
  'A1 正文：命名规则。',
  '',
  '### A1.1 子步骤',
  '',
  '子步骤正文也要跟着 A1 一起切走。',
  '',
  '---',
  '',
  '## A2. 节拍解析',
  '',
  'A2 正文：解析全部节拍。',
  '',
  '---',
  '',
  '## 在画布上推进',
  '',
  '收尾段：不要被最后一个阶段吞掉。',
  '',
  '## 按当前创作问题读取方法',
  '',
  '| 问题 | 读取 |',
  '|---|---|',
  '| 打光 | methods/colorAndLight.md |',
  '',
].join('\n')

/** 一段不带任何标题的填充正文：把夹具撑过拆条阈值，又不改动标题结构。 */
const FILLER = `${'填充正文，只为把夹具撑到拆条阈值以上。'.repeat(40)}\n\n`

/**
 * 撑长后的工作流夹具：每段正文塞 7 份填充（≈5600 字），整篇≈1.7 万字，越过
 * `DOC_SPLIT_CHARS` 才会触发「按标题拆条」；每段仍远小于 `DOC_PART_MAX_CHARS`。
 */
const WORKFLOW_FIXTURE_LONG = ['A0 正文：判断输入类型。', 'A1 正文：命名规则。', 'A2 正文：解析全部节拍。'].reduce(
  (acc, marker) => acc.replace(marker, `${marker}\n\n${FILLER.repeat(7)}`),
  WORKFLOW_FIXTURE,
)

function makeFixture() {
  const root = tmpDir('fixture')
  const liblib = makeLiblibSource(path.join(root, 'liblib'), [
    {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      name: '配音口播脚本生成',
      description: '给短视频生成配音口播稿',
      useScenario: '需要配音时',
      doc: '# 配音口播\n\n正文一',
    },
    {
      id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      name: '电商主图生成',
      description: '生成商品主图',
      useScenario: '电商上架',
      doc: '# 电商主图\n\n正文二',
    },
  ])
  const toonflow = makeToonflowSource(path.join(root, 'toonflow'), {
    'workflow/SKILL.md': WORKFLOW_FIXTURE_LONG,
    'canvas/SKILL.md': '---\ndescription: 画布操作说明。\n---\n\n# 画布操作手册\n\n画布上的操作方式。\n',
    'v118workflow/references/knowledge/shotCraft.md': '# 镜头方法\n\n镜头设计与表演的方法说明。\n',
  })
  return { root, liblib, toonflow }
}

// ------------------------------------------------------------------ 单元：切分

test('splitMarkdown 按编号标题切分，总览与尾部路由表留在 rest', () => {
  const { parts, rest, mode } = splitMarkdown(WORKFLOW_FIXTURE)

  // 编号标题是最强的结构信号：`## A0.` 这种一节一条
  assert.equal(mode, 'numbered')
  assert.deepEqual(
    parts.map((p) => p.part),
    ['A0', 'A1', 'A2'],
  )
  assert.equal(parts[1].title, '资产命名')
  // 子小节（### A1.1）跟着它的阶段走，不被当成新阶段
  assert.match(parts[1].body, /### A1\.1 子步骤/)
  // 开头总览与结尾「在画布上推进 / 路由表」都不能丢
  assert.match(rest, /这是总览段/)
  assert.match(rest, /## 在画布上推进/)
  assert.match(rest, /## 按当前创作问题读取方法/)
  // 最后一个阶段不许吞掉尾部
  assert.doesNotMatch(parts[2].body, /在画布上推进/)
})

test('splitMarkdown 匹配不到两个以上阶段时返回 null（由调用方整篇入一条）', () => {
  assert.equal(splitMarkdown('# 只有标题\n\n没有阶段。\n'), null)
  assert.equal(splitMarkdown('## A0. 只有一个\n\n正文\n'), null)
})

test('splitMarkdown 没有编号标题时按标题装箱，每节都落进某个分条', () => {
  const section = (i) => `## 第 ${i} 部分\n\n${'正文'.repeat(1500)}\n\n`
  const content = `# 长文档\n\n开头说明。\n\n${[1, 2, 3, 4, 5, 6].map(section).join('')}`
  const split = splitMarkdown(content)

  assert.ok(split, '应当切得动')
  assert.equal(split.mode, 'chunked')
  assert.ok(split.parts.length >= 2, '应当切成多条')
  // 每条都在目标上限内（装箱的上限，不是硬上限）
  for (const part of split.parts) assert.ok([...part.body].length <= DOC_PART_MAX_CHARS)
  // 分条号是可预测的 p1/p2/…
  assert.deepEqual(
    split.parts.map((p) => p.part),
    split.parts.map((_, i) => `p${i + 1}`),
  )
  // 一个标题都不许丢（分条 + rest 合起来就是原文的行集合）
  const joined = [...split.parts.map((p) => p.body), split.rest].join('\n')
  for (let i = 1; i <= 6; i += 1) assert.match(joined, new RegExp(`## 第 ${i} 部分`))
})

test('splitMarkdown 单节自己就超目标上限时独占一条，不把一节劈两半', () => {
  const huge = `## 巨大一节\n\n${'正文'.repeat(7000)}\n\n`
  const content = `# 长文档\n\n${huge}## 小一节\n\n${'正文'.repeat(100)}\n`
  const split = splitMarkdown(content)

  assert.ok(split)
  assert.equal(split.parts.length, 2)
  assert.match(split.parts[0].body, /## 巨大一节/)
  // 略胖但仍在硬上限内，不丢内容
  assert.ok([...split.parts[0].body].length <= DOC_MAX_CHARS)
})

test('splitMarkdown 切不动时返回 null（整篇入一条 + 截断标记的兜底路径）', () => {
  // 没有任何标题
  assert.equal(splitMarkdown(`${'正文段落。\n\n'.repeat(50)}`), null)
  // 只有一层标题、且整篇只有一个分条：不给切
  assert.equal(splitMarkdown(`# 标题\n\n${'正文。'.repeat(20)}\n`), null)
})

// ------------------------------------------------------------------ 单元：截断

test('clampDoc 按码点计数与截断，代理对不被劈成半个字符', () => {
  const short = clampDoc('中文正文')
  assert.deepEqual(short, { doc: '中文正文', truncated: false, chars: 4 })

  const emoji = '🎬'.repeat(DOC_MAX_CHARS + 10)
  const cut = clampDoc(emoji)
  assert.equal(cut.truncated, true)
  assert.equal(cut.chars, DOC_MAX_CHARS)
  assert.equal([...cut.doc].length, DOC_MAX_CHARS)
  // 截断后仍是完整码点：首尾都是完整的 🎬
  assert.equal(cut.doc.endsWith('🎬'), true)
  assert.equal(cut.doc.isWellFormed(), true)
})

// ------------------------------------------------------------------ 单元：frontmatter

test('parseFrontmatter 取出 description / metadata.version / displayName 且保留正文', () => {
  const { meta, body } = parseFrontmatter(WORKFLOW_FIXTURE)
  assert.equal(meta.description, '画布制作工作流的测试夹具描述。')
  assert.equal(meta['metadata.version'], '9.9.9')
  assert.equal(meta['metadata.displayName'], '测试工作流')
  assert.match(body, /^# 测试工作流/)
  // frontmatter 已被剥掉：正文不再以分隔线开头（段间的 `---` 是源文件正文，保留）
  assert.equal(body.startsWith('---'), false)
})

test('parseFrontmatter 对没有 frontmatter 的文件原样返回', () => {
  const raw = '# 镜头方法\n\n正文。\n'
  const { meta, body } = parseFrontmatter(raw)
  assert.deepEqual(meta, {})
  assert.equal(body, raw)
})

// ------------------------------------------------------------------ 单元：分类

test('基础分类规则表冻结：不含 Toonflow 新增类目，顺序敏感命中即止', () => {
  const baseKeys = BASE_CATEGORY_RULES.map((r) => r.key)
  assert.deepEqual(baseKeys, ['audio', 'prompt', 'shot', 'script', 'character', 'commerce', 'video', 'image'])
  // 新增类目必须只出现在扩展表里，否则老条目的分类会漂移。
  // `prompt` 是两表共用（骨架里会去重），不算新增。
  for (const key of ['director', 'lighting', 'narrative', 'asset', 'pipeline']) {
    assert.equal(METHOD_CATEGORY_RULES.map((r) => r.key).includes(key), true, `${key} 应在扩展表里`)
    assert.equal(baseKeys.includes(key), false, `${key} 不应出现在基础规则表`)
  }
  // 顺序：'分镜' 同时含 shot 与 script 的关键词？不会——但 audio 必须先于 video
  assert.equal(classify(['配音视频']), 'audio')
  assert.equal(classify(['分镜脚本']), 'shot')
  assert.equal(classify(['完全无关的文本']), 'other')
  // 大写写法也要命中（数据里 BGM / TVC / 3D 大小写混用）
  assert.equal(classify(['BGM 制作']), 'audio')
  assert.equal(classify(['TVC 广告']), 'commerce')
})

test('categorySkeleton 里 prompt 只出现一次且 other 永远最后', () => {
  const skeleton = categorySkeleton()
  const keys = skeleton.map((c) => c.key)
  assert.equal(keys.filter((k) => k === 'prompt').length, 1)
  assert.equal(keys[keys.length - 1], 'other')
  // 老分类的相对顺序不变
  assert.deepEqual(keys.slice(0, 8), ['audio', 'prompt', 'shot', 'script', 'character', 'commerce', 'video', 'image'])
  assert.equal(new Set(keys).size, keys.length)
})

test('slugOf 生成不含斜杠的 id 片段（{id} 是路由路径参数）', () => {
  const slug = slugOf('workflow/references/methods/colorAndLight.md')
  assert.equal(slug, 'workflow-references-methods-colorandlight')
  assert.equal(slug.includes('/'), false)
})

// ------------------------------------------------------------------ 端到端：build

test('build 合并两个来源：条数、正文、分类、来源标注都符合契约', () => {
  const { liblib, toonflow } = makeFixture()
  const out = tmpDir('out')
  const stats = build({ source: liblib, toonflowSource: toonflow, out })

  // liblib 2 条 + toonflow 3 篇（workflow 拆成 1 总览 + 3 分条）
  assert.equal(stats.total, 2 + 4 + 1 + 1)
  assert.equal(stats.hasDoc, stats.total)
  assert.equal(stats.truncated, 0)

  const catalog = JSON.parse(fs.readFileSync(path.join(out, 'skill_catalog.json'), 'utf8'))
  const docs = fs
    .readFileSync(path.join(out, 'skill_docs.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

  // 列表按 id 升序，jsonl 同序，且 id 唯一
  const ids = catalog.list.map((item) => item.id)
  assert.deepEqual(ids, [...ids].sort())
  assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(
    docs.map((d) => d.id),
    [...docs.map((d) => d.id)].sort(),
  )
  assert.equal(docs.length, catalog.list.filter((i) => i.has_doc).length)

  // 来源可区分
  assert.equal(catalog.list.filter((i) => i.source === 'liblib').length, 2)
  assert.equal(catalog.list.filter((i) => i.source === 'toonflow').length, 6)

  // 检索词只给第二个来源：LibTV 那批恒为空（服务端据此保证「扩匹配面不动老条目」）
  for (const item of catalog.list.filter((i) => i.source === 'liblib')) {
    assert.deepEqual(item.keywords, [], `${item.id} 不该有检索词`)
  }
  for (const item of catalog.list.filter((i) => i.source === 'toonflow')) {
    assert.ok(Array.isArray(item.keywords), `${item.id} 缺少 keywords`)
    assert.ok(item.keywords.length > 0, `${item.id} 的 keywords 不该为空`)
    // 检索词不能漏进 description：那是给人读的文案
    assert.equal(item.description.includes('检索词：'), false, `${item.id} 的 description 被污染了`)
  }
  assert.deepEqual(
    catalog.sources.map((s) => s.id),
    ['liblib', 'toonflow'],
  )
  const toonflowSource = catalog.sources.find((s) => s.id === 'toonflow')
  assert.equal(toonflowSource.license.spdx, 'MIT')
  assert.equal(toonflowSource.license.copyright, 'Copyright (c) 2026 HBAI-Ltd')

  // 每个 toonflow 条目都带相对路径（不含绝对路径，确定性要求）
  for (const item of catalog.list.filter((i) => i.source === 'toonflow')) {
    assert.ok(item.source_path, `${item.id} 缺少 source_path`)
    assert.equal(path.isAbsolute(item.source_path), false)
    assert.equal(item.source_path.includes(REPO_ROOT), false)
  }

  // 分类计数自洽
  const byCategory = new Map(catalog.categories.map((c) => [c.key, c]))
  const sum = catalog.categories.reduce((acc, c) => acc + c.total, 0)
  assert.equal(sum, catalog.list.length)
  for (const item of catalog.list) assert.ok(byCategory.has(item.category), `未知分类 ${item.category}`)
})

test('build 给 workflow/SKILL.md 拆出总览 + 分条，分条带 parent/part 且互相指路', () => {
  const { liblib, toonflow } = makeFixture()
  const out = tmpDir('out-split')
  build({ source: liblib, toonflowSource: toonflow, out })

  const catalog = JSON.parse(fs.readFileSync(path.join(out, 'skill_catalog.json'), 'utf8'))
  const docs = new Map(
    fs
      .readFileSync(path.join(out, 'skill_docs.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const row = JSON.parse(line)
        return [row.id, row.doc]
      }),
  )

  const parent = catalog.list.find((i) => i.id === 'toonflow-workflow-skill')
  assert.ok(parent, '缺少总览条目')
  assert.equal(parent.parent, undefined)
  assert.equal(parent.part, undefined)
  assert.equal(parent.name, '测试工作流')

  const parts = catalog.list.filter((i) => i.parent === 'toonflow-workflow-skill')
  assert.deepEqual(
    parts.map((i) => i.part),
    ['A0', 'A1', 'A2'],
  )
  for (const part of parts) {
    assert.equal(part.source_path, 'workflow/SKILL.md')
    const doc = docs.get(part.id)
    // 正文头部必须带 MIT 归属
    assert.match(doc, /MIT License · Copyright \(c\) 2026 HBAI-Ltd/)
    assert.match(doc, /Toonflow 方法论技能包/)
    // 分条指回总览
    assert.match(doc, /总览与路由表见 `toonflow-workflow-skill`/)
  }

  // 总览条目里有指向每个分条的索引表
  const parentDoc = docs.get('toonflow-workflow-skill')
  for (const part of parts) assert.match(parentDoc, new RegExp(`\`${part.id}\``))
  assert.match(parentDoc, /## 分条索引（A0–A2）/)
  // 总览条目保留尾部路由表，且不重复堆分隔线
  assert.match(parentDoc, /## 按当前创作问题读取方法/)
  assert.match(parentDoc, /打光/)
  assert.doesNotMatch(parentDoc, /\n---\n---\n/)
})

test('build 给超长 LibTV 正文拆条：分条继承模板类目，且不再截断', () => {
  const id = 'dddddddddddddddddddddddddddddddd'
  const chapter = (i) => `## 第 ${i} 章\n\n${'模板正文。'.repeat(1000)}\n\n`
  const bigDoc = `# 电商主图超长模板\n\n开头说明。\n\n${[1, 2, 3, 4, 5, 6].map(chapter).join('')}`
  assert.ok([...bigDoc].length > DOC_MAX_CHARS, '夹具必须超过硬上限才会触发拆条')

  const root = tmpDir('liblib-split')
  const liblib = makeLiblibSource(path.join(root, 'liblib'), [
    { id, name: '电商主图超长模板', description: '生成商品主图', useScenario: '电商上架', doc: bigDoc },
  ])
  const { toonflow } = makeFixture()
  const out = tmpDir('out-liblib-split')
  const stats = build({ source: liblib, toonflowSource: toonflow, out })

  // 拆条的意义就在这：这份正文不再被截断
  assert.equal(stats.truncated, 0)
  assert.equal(LIBLIB_SPLIT_CHARS, DOC_MAX_CHARS)

  const catalog = JSON.parse(fs.readFileSync(path.join(out, 'skill_catalog.json'), 'utf8'))
  const docs = new Map(
    fs
      .readFileSync(path.join(out, 'skill_docs.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const row = JSON.parse(line)
        return [row.id, row]
      }),
  )

  const parent = catalog.list.find((i) => i.id === id)
  assert.ok(parent, '缺少模板入口条')
  assert.equal(parent.part, undefined)
  assert.equal(parent.source, 'liblib')

  const parts = catalog.list.filter((i) => i.parent === id)
  assert.ok(parts.length >= 2, '长正文应当切成多条')
  for (const part of parts) {
    // 零漂移的关键：分条沿用模板自己的类目，不重新分类
    assert.equal(part.category, parent.category)
    assert.equal(part.source, 'liblib')
    assert.match(part.id, new RegExp(`^${id}-p\\d+$`))
    assert.ok(part.doc_chars <= DOC_MAX_CHARS)
    assert.match(part.scenario, new RegExp(`分条 ${part.part}`))
  }
  // 一条都不许再是截断状态
  for (const row of docs.values()) assert.equal(row.truncated, false, `${row.id} 仍被截断`)

  // 正文不丢：每章都还在，且入口条的索引表指向每个分条
  const joined = [...docs.values()].map((row) => row.doc).join('\n')
  for (let i = 1; i <= 6; i += 1) assert.match(joined, new RegExp(`第 ${i} 章`))
  for (const part of parts) assert.match(docs.get(id).doc, new RegExp(`\`${part.id}\``))
})

test('build 保持确定性：两次运行产物逐字节一致', () => {
  const { liblib, toonflow } = makeFixture()
  const outA = tmpDir('det-a')
  const outB = tmpDir('det-b')
  build({ source: liblib, toonflowSource: toonflow, out: outA })
  build({ source: liblib, toonflowSource: toonflow, out: outB })

  for (const name of ['skill_catalog.json', 'skill_docs.jsonl']) {
    const a = fs.readFileSync(path.join(outA, name))
    const b = fs.readFileSync(path.join(outB, name))
    assert.equal(a.equals(b), true, `${name} 两次运行不一致`)
    // 确定性还要求产物里不出现绝对路径
    assert.equal(a.includes(Buffer.from(outA)), false, `${name} 里出现了输出绝对路径`)
  }
})

test('build 对解析失败非 0 退出（来源缺失 / JSON 坏了 / id 重复）', () => {
  const { liblib, toonflow } = makeFixture()
  const out = tmpDir('err')

  assert.throws(
    () => build({ source: path.join(liblib, '不存在'), toonflowSource: toonflow, out }),
    /skill-templates\.json 读取失败/,
  )
  assert.throws(
    () => build({ source: liblib, toonflowSource: path.join(toonflow, '不存在'), out }),
    /Toonflow 来源目录不存在/,
  )

  // id 重复必须报错，不能静默去重
  const dup = makeLiblibSource(tmpDir('dup'), [
    { id: 'cccccccccccccccccccccccccccccccc', name: '重复一' },
    { id: 'cccccccccccccccccccccccccccccccc', name: '重复二' },
  ])
  assert.throws(() => build({ source: dup, toonflowSource: toonflow, out }), /templateUuid 重复/)

  // 坏 JSON
  const broken = tmpDir('broken')
  fs.writeFileSync(path.join(broken, 'skill-templates.json'), '{ not json', 'utf8')
  assert.throws(() => build({ source: broken, toonflowSource: toonflow, out }), /不是合法 JSON/)
})

// ------------------------------------------------------------------ 与真实语料的一致性

test('TOONFLOW_CATEGORY_BY_PATH 的键都能在真实语料里找到（防上游改名）', (t) => {
  if (!fs.existsSync(DEFAULT_TOONFLOW_SOURCE)) {
    t.skip(`真实语料不在本机：${DEFAULT_TOONFLOW_SOURCE}`)
    return
  }
  const files = new Set(listMarkdownFiles(DEFAULT_TOONFLOW_SOURCE))
  const missing = Object.keys(TOONFLOW_CATEGORY_BY_PATH).filter((relPath) => !files.has(relPath))
  assert.deepEqual(missing, [], `类目表里这些路径在语料里不存在：${missing.join(', ')}`)
})

test('真实语料：超过拆条阈值的 Markdown 都切得开，且一个字都不丢', (t) => {
  if (!fs.existsSync(DEFAULT_TOONFLOW_SOURCE)) {
    t.skip(`真实语料不在本机：${DEFAULT_TOONFLOW_SOURCE}`)
    return
  }
  const oversized = []
  for (const relPath of listMarkdownFiles(DEFAULT_TOONFLOW_SOURCE)) {
    const { body } = parseFrontmatter(fs.readFileSync(path.join(DEFAULT_TOONFLOW_SOURCE, relPath), 'utf8'))
    if ([...body].length > DOC_SPLIT_CHARS) oversized.push({ relPath, body })
  }
  assert.ok(oversized.length > 0, `语料里居然没有超过 ${DOC_SPLIT_CHARS} 字的文件？阈值或语料变了`)

  for (const { relPath, body } of oversized) {
    const split = splitMarkdown(body)
    assert.ok(split, `${relPath} 超过 ${DOC_SPLIT_CHARS} 字却切不开（会退回截断）`)
    assert.ok(split.parts.length >= 2, `${relPath} 只切出 ${split.parts.length} 条`)
    for (const part of split.parts) {
      assert.ok([...part.body].length <= DOC_MAX_CHARS, `${relPath} 的 ${part.part} 仍超硬上限`)
    }
    // 分条 + rest 必须还原原文的每一行：拆条只换位置，不删内容
    const joined = [...split.parts.map((part) => part.body), split.rest].join('\n')
    for (const line of body.split('\n')) {
      if (line.trim()) assert.ok(joined.includes(line), `${relPath} 丢了一行：${line.slice(0, 40)}`)
    }
  }
})

test('SOURCES 里 toonflow 的 MIT 归属完整', () => {
  const toonflow = SOURCES.find((s) => s.id === 'toonflow')
  assert.equal(toonflow.license.spdx, 'MIT')
  assert.equal(toonflow.license.copyright, 'Copyright (c) 2026 HBAI-Ltd')
  assert.match(toonflow.license.upstream, /Toonflow-app/)
})
