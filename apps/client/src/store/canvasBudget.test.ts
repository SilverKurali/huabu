import { describe, expect, it } from 'vitest'

import type { CanvasNode } from './canvas'
import {
  MAX_CANVAS_NODES,
  MAX_SAVE_BYTES,
  checkCanvasBudget,
  pendingSaveBytes,
  type CanvasParts,
} from './canvasBudget'

const node = (id: string, prompt = ''): CanvasNode => ({
  id,
  type: 'image',
  position: { x: 0, y: 0 },
  data: { kind: 'image', title: id, status: 'idle', prompt },
})

const parts = (nodes: CanvasNode[]): CanvasParts => ({
  nodes, edges: [], groups: [], viewport: { x: 0, y: 0, zoom: 1 },
})

describe('画布容量预算', () => {
  it('字节数与真实保存载荷同形（含参数与视口）', () => {
    const bytes = pendingSaveBytes(parts([node('a', '一只猫')]))
    expect(bytes).toBeGreaterThan(0)
    // 同一份输入两次结果必须一致，才能当预算用
    expect(pendingSaveBytes(parts([node('a', '一只猫')]))).toBe(bytes)
    expect(pendingSaveBytes(parts([node('a', '一只猫'), node('b')]))).toBeGreaterThan(bytes)
  })

  it('节点数超上限时拒绝并给出中文原因', () => {
    const nodes = Array.from({ length: MAX_CANVAS_NODES + 1 }, (_, i) => node(`n${i}`))
    const result = checkCanvasBudget(parts(nodes))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain(String(MAX_CANVAS_NODES))
    expect(result.reason).toContain('画布未改动')
  })

  it('体积超上限时拒绝（节点数没超也要拦）', () => {
    // 用少量节点塞大提示词：节点数远低于上限，但保存体积超了
    const big = 'x'.repeat(200_000)
    const nodes = Array.from({ length: 20 }, (_, i) => node(`n${i}`, big))
    const result = checkCanvasBudget(parts(nodes))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('保存上限')
    expect(result.reason).toContain('画布未改动')
  })

  it('中文提示词按 UTF-8 字节计数，不受 UTF-16 码元数蒙蔽', () => {
    // 1.2M 个汉字：码元数 1.2M（旧实现会判 ~1.2MB 放行），真实 UTF-8 是 3.6MB
    const chinese = '中'.repeat(1_200_000)
    expect(chinese.length).toBeLessThan(MAX_SAVE_BYTES)
    const bytes = pendingSaveBytes(parts([node('a', chinese)]))
    expect(bytes).toBeGreaterThanOrEqual(chinese.length * 3)
    expect(bytes).toBeGreaterThan(MAX_SAVE_BYTES)
    const result = checkCanvasBudget(parts([node('a', chinese)]))
    expect(result.ok).toBe(false)
  })

  it('刚好在上限内时通过，并给出字节数', () => {
    const result = checkCanvasBudget(parts([node('a', 'x'.repeat(100))]))
    expect(result.ok).toBe(true)
    expect(result.bytes ?? 0).toBeGreaterThan(0)
  })

  it('上限常量与后端约束一致：节点 500、保存 3.5MB（后端 4MiB 留余量）', () => {
    expect(MAX_CANVAS_NODES).toBe(500)
    expect(MAX_SAVE_BYTES).toBe(3_500_000)
    expect(MAX_SAVE_BYTES).toBeLessThan(4 * 1024 * 1024)
  })
})
