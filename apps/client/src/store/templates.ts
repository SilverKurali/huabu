import type { CanvasEdgeDto, CanvasGroupDto, CanvasNodeDto } from '@/api/client'
import type { NodeKind } from '@huabu/shared'

import type { GraphDraft } from './graphCodec'

/**
 * 一键起步模板。
 *
 * 只做"从零开始也真的能跑"的三条链：都不依赖已有素材，第一个节点是文本节点，
 * 用户点一下就有可编辑的流程，而不是对着空画布发呆。
 * 模型按当前已配置的目录预填；某一环没有可用模型时模板整体不可用，
 * 由界面给中文原因，绝不插入一个点了没反应的节点。
 */
export type TemplateId = 'text-image-video' | 'text-image' | 'text-audio'

export interface CanvasTemplate {
  id: TemplateId
  name: string
  description: string
  /** 这条链需要哪些类型的模型，缺一个就不可用 */
  requires: NodeKind[]
  build: (ctx: TemplateContext) => GraphDraft
}

export interface TemplateContext {
  /** 从当前坐标开始排布 */
  origin: { x: number; y: number }
  /** 为某种节点挑一个可用模型；没有则 undefined */
  modelFor: (kind: NodeKind) => string | undefined
  newId: (kind: NodeKind) => string
}

const GAP_X = 420

function node(
  id: string,
  kind: NodeKind,
  title: string,
  x: number,
  y: number,
  patch: { prompt?: string; model_id?: string } = {},
): CanvasNodeDto {
  return {
    id,
    kind,
    title,
    x,
    y,
    status: 'idle',
    params: { prompt: patch.prompt ?? '', model_id: patch.model_id ?? undefined },
    asset_id: null,
  }
}

function edge(source: string, target: string): CanvasEdgeDto {
  return { id: `edge-${source}-${target}`, source, target }
}

function chain(ctx: TemplateContext, spec: { kind: NodeKind; title: string; prompt?: string }[]): GraphDraft {
  const nodes: CanvasNodeDto[] = []
  const edges: CanvasEdgeDto[] = []
  spec.forEach((step, index) => {
    const id = ctx.newId(step.kind)
    nodes.push(node(
      id, step.kind, step.title,
      ctx.origin.x + index * GAP_X, ctx.origin.y,
      { prompt: step.prompt, model_id: ctx.modelFor(step.kind) },
    ))
    if (index > 0) edges.push(edge(nodes[index - 1].id, id))
  })
  const groups: CanvasGroupDto[] = []
  return { nodes, edges, groups }
}

/**
 * 模板塞进节点的占位提示语。单一来源：TEMPLATES 引用这里的常量，
 * `runGuards` 也引用同一个集合拦截——占位语绝不能被当成真提示词提交
 * （实测事故：一键模板 + 「运行全部」把"在这里写你要的画面…"原样
 * 发给了模型，整条链白跑白扣）。
 */
export const PLACEHOLDER_PROMPTS = {
  sceneDetail: '在这里写你要的画面（谁、在哪、做什么、什么光线）',
  sceneStyle: '在这里写你要的画面（主体、风格、构图）',
  dialogue: '在这里写要念出来的台词',
  videoMotion: '在这里写运镜描述（如：缓慢推进、横摇跟拍）',
} as const

export const TEMPLATE_PLACEHOLDERS: ReadonlySet<string> = new Set<string>(
  Object.values(PLACEHOLDER_PROMPTS),
)

export const TEMPLATES: CanvasTemplate[] = [
  {
    id: 'text-image-video',
    name: '文 → 图 → 视频',
    description: '写一段画面描述，出图，再让这张图动起来',
    requires: ['image', 'video'],
    build: (ctx) => chain(ctx, [
      { kind: 'text', title: '画面描述', prompt: PLACEHOLDER_PROMPTS.sceneDetail },
      { kind: 'image', title: '出图', prompt: '' },
      { kind: 'video', title: '首帧生视频', prompt: PLACEHOLDER_PROMPTS.videoMotion },
    ]),
  },
  {
    id: 'text-image',
    name: '文 → 图',
    description: '最短的一条出图链，先熟悉流程再往下加节点',
    requires: ['image'],
    build: (ctx) => chain(ctx, [
      { kind: 'text', title: '画面描述', prompt: PLACEHOLDER_PROMPTS.sceneStyle },
      { kind: 'image', title: '出图', prompt: '' },
    ]),
  },
  {
    id: 'text-audio',
    name: '文案 → 配音',
    description: '把台词写成音频，选好音色直接生成',
    requires: ['audio'],
    build: (ctx) => chain(ctx, [
      { kind: 'text', title: '台词', prompt: PLACEHOLDER_PROMPTS.dialogue },
      { kind: 'audio', title: '配音', prompt: '' },
    ]),
  },
]

export function findTemplate(id: string): CanvasTemplate | undefined {
  return TEMPLATES.find((template) => template.id === id)
}

/** 缺哪些类型的模型：空数组表示这个模板可以直接用 */
export function missingKinds(template: CanvasTemplate, modelFor: (kind: NodeKind) => string | undefined): NodeKind[] {
  return template.requires.filter((kind) => !modelFor(kind))
}

export function describeMissing(kinds: NodeKind[]): string {
  const labels: Record<string, string> = {
    image: '图片', video: '视频', audio: '音频', text: '文本',
  }
  const names = kinds.map((kind) => labels[kind] ?? kind).join('、')
  return `后台还没有配置${names}模型，这个模板暂时用不了。请联系管理员在后台启用后再试。`
}
