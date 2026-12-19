import { describe, expect, it } from 'vitest'

import { ApiError, type SkillCategory } from '@/api/client'

import {
  ALL_CATEGORY,
  CASCADE_STEP,
  INSERT_OFFSET,
  SEARCH_MAX_LENGTH,
  SESSION_EXPIRED,
  categoryTabs,
  composeSkillPrompt,
  describeError,
  formatCount,
  insertPosition,
  nodeKindLabel,
  pageCount,
  rangeText,
  screenToFlow,
  searchTooLong,
} from './skillPrompt'

const categories: SkillCategory[] = [
  { key: 'audio', label: '音频与配音', total: 40 },
  { key: 'shot', label: '分镜与镜头', total: 120 },
]

describe('技能库纯函数：提示词', () => {
  it('包含名称、说明、场景与输出要求，字段各占一行', () => {
    const prompt = composeSkillPrompt({
      name: '软糯Q弹黏土风',
      description: '把真人照片转成黏土质感',
      scenario: '角色定妆',
      input_spec: '一张正面照',
      output_spec: '输出 1080P 竖版视频',
    })
    expect(prompt).toContain('软糯Q弹黏土风')
    expect(prompt).toContain('把真人照片转成黏土质感')
    expect(prompt).toContain('角色定妆')
    expect(prompt).toContain('一张正面照')
    expect(prompt).toContain('输出 1080P 竖版视频')
    expect(prompt.split('\n')).toHaveLength(5)
  })

  it('空字段整段省略，不留空标签；名称缺失也不留白', () => {
    const prompt = composeSkillPrompt({ name: '  ', description: '', scenario: '   ' })
    expect(prompt).toBe('【技能】未命名技能')
  })

  it('字段里的换行压成一行：提示词一段一行才读得出来', () => {
    const prompt = composeSkillPrompt({ name: 'A', description: '第一行\n\n第二行' })
    expect(prompt).toContain('【说明】第一行 第二行')
    expect(prompt.split('\n')).toHaveLength(2)
  })
})

describe('技能库纯函数：分类与文案', () => {
  it('标签栏是「全部」加服务端分类，顺序保持服务端给的', () => {
    expect(categoryTabs(categories)).toEqual([
      { key: ALL_CATEGORY, label: '全部' },
      { key: 'audio', label: '音频与配音' },
      { key: 'shot', label: '分镜与镜头' },
    ])
  })

  it('重复/空 key 的分类只留一条，不会出现两个无差别标签', () => {
    const tabs = categoryTabs([
      { key: 'shot', label: '分镜与镜头', total: 1 },
      { key: 'shot', label: '分镜', total: 2 },
      { key: '', label: '空', total: 0 },
      { key: 'all', label: '全部', total: 3 },
    ])
    expect(tabs.map((tab) => tab.key)).toEqual(['all', 'shot'])
  })

  it('node_kind 给中文名，未知值退到文本', () => {
    expect(nodeKindLabel('text')).toBe('文本')
    expect(nodeKindLabel('image')).toBe('图片')
    expect(nodeKindLabel('video')).toBe('视频')
    expect(nodeKindLabel('audio')).toBe('音频')
    expect(nodeKindLabel('mystery')).toBe('文本')
  })

  it('点赞/使用量过万折成「万」', () => {
    expect(formatCount(0)).toBe('0')
    expect(formatCount(Number.NaN)).toBe('0')
    expect(formatCount(987)).toBe('987')
    expect(formatCount(10000)).toBe('1万')
    expect(formatCount(12345)).toBe('1.2万')
  })

  it('分页文案与总页数：空列表也算 1 页，越界页码不写出倒挂区间', () => {
    expect(pageCount(0, 24)).toBe(1)
    expect(pageCount(48, 24)).toBe(2)
    expect(pageCount(49, 24)).toBe(3)
    expect(rangeText(1, 24, 0)).toBe('暂无技能')
    expect(rangeText(1, 24, 1581)).toBe('第 1-24 条 / 共 1581 条')
    expect(rangeText(99, 24, 100)).toBe('第 100-100 条 / 共 100 条')
  })

  it('搜索词按字符计长度（中文一个字一个）', () => {
    expect(searchTooLong('技'.repeat(SEARCH_MAX_LENGTH))).toBe(false)
    expect(searchTooLong('技'.repeat(SEARCH_MAX_LENGTH + 1))).toBe(true)
  })
})

describe('技能库纯函数：错误文案', () => {
  it('401 统一提示去重新登录', () => {
    expect(describeError(new ApiError('unauthorized', '未登录', 401), '技能列表加载失败'))
      .toBe(SESSION_EXPIRED)
  })

  it('其它错误保留服务端原话，套在场景前缀后', () => {
    expect(describeError(new Error('服务器打盹'), '技能列表加载失败'))
      .toBe('技能列表加载失败：服务器打盹')
  })

  it('非 Error 的抛出物不编造细节', () => {
    expect(describeError('炸了', '技能列表加载失败')).toBe('技能列表加载失败')
    expect(describeError(new Error('   '), '技能详情加载失败')).toBe('技能详情加载失败')
  })
})

describe('技能库纯函数：插入落点', () => {
  it('屏幕坐标按 viewport 与 zoom 反算画布坐标', () => {
    expect(screenToFlow({ x: 200, y: 100 }, { x: 50, y: 20, zoom: 2 }))
      .toEqual({ x: 75, y: 40 })
  })

  it('落点是视图中心偏左上，不是原点', () => {
    const point = insertPosition({ x: 0, y: 0, zoom: 1 }, { width: 1024, height: 768 })
    expect(point).toEqual({
      x: 1024 / 2 + INSERT_OFFSET.x,
      y: 768 / 2 + INSERT_OFFSET.y,
    })
    expect(point).not.toEqual({ x: 0, y: 0 })
  })

  it('zoom 跟随：放大后同样的屏幕中心对应更靠左上的画布点', () => {
    const flat = insertPosition({ x: 0, y: 0, zoom: 1 }, { width: 1024, height: 768 })
    const zoomed = insertPosition({ x: 0, y: 0, zoom: 2 }, { width: 1024, height: 768 })
    expect(zoomed.x).toBeLessThan(flat.x)
    expect(zoomed.y).toBeLessThan(flat.y)
  })

  it('已被占用的位置沿右下错开，连插不会叠成一摞', () => {
    const base = insertPosition({ x: 0, y: 0, zoom: 1 }, { width: 1024, height: 768 })
    const second = insertPosition({ x: 0, y: 0, zoom: 1 }, { width: 1024, height: 768 }, [base])
    const third = insertPosition(
      { x: 0, y: 0, zoom: 1 },
      { width: 1024, height: 768 },
      [base, second],
    )
    expect(second).toEqual({ x: base.x + CASCADE_STEP, y: base.y + CASCADE_STEP })
    expect(third).toEqual({ x: base.x + 2 * CASCADE_STEP, y: base.y + 2 * CASCADE_STEP })
  })

  it('非法 viewport/窗口尺寸不产出 NaN', () => {
    const point = insertPosition(
      { x: Number.NaN, y: Number.NaN, zoom: 0 },
      { width: Number.NaN, height: 0 },
    )
    expect(Number.isFinite(point.x)).toBe(true)
    expect(Number.isFinite(point.y)).toBe(true)
  })
})
