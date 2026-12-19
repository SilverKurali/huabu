import { describe, expect, it } from 'vitest'

import type { NodeKind } from '@huabu/shared'

import { TEMPLATES, describeMissing, findTemplate, missingKinds } from './templates'

const ctx = (models: Partial<Record<NodeKind, string>> = { image: 'img-1', video: 'vid-1', audio: 'aud-1' }) => {
  let n = 0
  return {
    origin: { x: 100, y: 200 },
    modelFor: (kind: NodeKind) => models[kind],
    newId: (kind: NodeKind) => `${kind}-${++n}`,
  }
}

describe('起步模板', () => {
  it('三条模板都从文本节点开始，不依赖任何已有素材', () => {
    for (const template of TEMPLATES) {
      const graph = template.build(ctx())
      expect(graph.nodes[0].kind).toBe('text')
      expect(graph.nodes.every((node) => node.asset_id === null)).toBe(true)
    }
  })

  it('文→图→视频是一条首尾相连的链，模型已按目录预填', () => {
    const template = findTemplate('text-image-video')!
    const graph = template.build(ctx())
    expect(graph.nodes.map((n) => n.kind)).toEqual(['text', 'image', 'video'])
    expect(graph.edges).toHaveLength(2)
    expect(graph.edges[0]).toMatchObject({ source: graph.nodes[0].id, target: graph.nodes[1].id })
    expect(graph.edges[1]).toMatchObject({ source: graph.nodes[1].id, target: graph.nodes[2].id })
    expect(graph.nodes[1].params.model_id).toBe('img-1')
    expect(graph.nodes[2].params.model_id).toBe('vid-1')
  })

  it('节点横向排开且 id 唯一，重复插入也不会撞 id', () => {
    const template = findTemplate('text-image')!
    const graph = template.build(ctx())
    expect(graph.nodes.map((n) => n.x)).toEqual([100, 520])
    expect(new Set(graph.nodes.map((n) => n.id)).size).toBe(graph.nodes.length)
    expect(graph.nodes.every((n) => n.y === 200)).toBe(true)
  })

  it('文本节点不需要模型，缺模型判断只看图片/视频/音频', () => {
    const template = findTemplate('text-image-video')!
    expect(missingKinds(template, ctx({ image: 'i', video: 'v' }).modelFor)).toEqual([])
    expect(missingKinds(template, ctx({ image: 'i' }).modelFor)).toEqual(['video'])
    expect(missingKinds(template, ctx({}).modelFor)).toEqual(['image', 'video'])
  })

  it('缺模型时给出可理解的中文原因，而不是假成功', () => {
    expect(describeMissing(['video'])).toContain('还没有配置视频模型')
    expect(describeMissing(['image', 'audio'])).toContain('图片、音频')
  })

  it('未知模板 id 返回 undefined', () => {
    expect(findTemplate('nope')).toBeUndefined()
  })
})
