import { describe, expect, it } from 'vitest'

import type { LibraryItem } from '@/api/client'

import {
  MANAGE_MAX,
  MAX_SELECTION,
  displayName,
  formatBytes,
  formatWhen,
  isMediaKind,
  isPicked,
  kindLabel,
  pageCount,
  rangeText,
  removeManaged,
  removePicked,
  searchTooLong,
  toPicked,
  toggleManaged,
  togglePicked,
  type PickedItem,
} from './catalog'

const item = (id: string, kind = 'image', label = `文件-${id}`): LibraryItem => ({
  id, kind, mime: 'image/png', bytes: 2048, created_at: '2026-11-01T08:30:00Z', label, tags: [], rating: 0, rating_count: 0,
})

const pick = (id: string, kind: PickedItem['kind'] = 'image'): PickedItem => ({
  assetId: id, kind, label: `文件-${id}`,
})

describe('素材类型', () => {
  it('只认图片/音频/视频三类', () => {
    expect(isMediaKind('image')).toBe(true)
    expect(isMediaKind('audio')).toBe(true)
    expect(isMediaKind('video')).toBe(true)
    expect(isMediaKind('text')).toBe(false)
    expect(isMediaKind(undefined)).toBe(false)
    expect(kindLabel('video')).toBe('视频')
  })

  it('列表项转勾选快照：非法类型不给快照，空标题回退「类型 · 时间」', () => {
    expect(toPicked(item('a1', 'video'))).toEqual({ assetId: 'a1', kind: 'video', label: '文件-a1' })
    expect(toPicked(item('a2', 'text'))).toBeNull()
    expect(toPicked({ ...item('a3', 'audio'), label: '   ' })).toEqual({
      assetId: 'a3', kind: 'audio', label: `音频 · ${formatWhen('2026-11-01T08:30:00Z')}`,
    })
  })
})

describe('展示信息', () => {
  it('体积按量级给单位，非法值不编造 0 B', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
    expect(formatBytes(Number.NaN)).toBe('—')
  })

  it('时间用本地月-日 时:分；解析不了给破折号', () => {
    expect(formatWhen('2026-11-01T08:30:00Z')).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/)
    expect(formatWhen('not-a-date')).toBe('—')
  })
})

describe('勾选', () => {
  it('按点击顺序追加，重复点同一条是取消', () => {
    const first = togglePicked([], pick('a1'))
    expect(first.rejected).toBeNull()
    const second = togglePicked(first.picked, pick('a2'))
    expect(second.picked.map((entry) => entry.assetId)).toEqual(['a1', 'a2'])
    const removed = togglePicked(second.picked, pick('a1'))
    expect(removed.picked.map((entry) => entry.assetId)).toEqual(['a2'])
  })

  it('最多 12 项：第 13 项被拒绝，且不静默截断已有选择', () => {
    let picked: PickedItem[] = []
    for (let i = 0; i < MAX_SELECTION; i += 1) {
      picked = togglePicked(picked, pick(`a${i}`)).picked
    }
    expect(picked).toHaveLength(MAX_SELECTION)
    const overflow = togglePicked(picked, pick('a99'))
    expect(overflow.rejected).toBe('limit')
    expect(overflow.picked).toHaveLength(MAX_SELECTION)
    expect(overflow.picked.map((entry) => entry.assetId)).not.toContain('a99')
  })

  it('同一个 id 只会出现一次（跨页重复勾选不会翻倍）', () => {
    const once = togglePicked([], pick('a1')).picked
    const twice = togglePicked(once, pick('a1'))
    expect(twice.picked).toHaveLength(0)
    const manual = togglePicked([pick('a1')], pick('a1'))
    expect(manual.picked.filter((entry) => entry.assetId === 'a1')).toHaveLength(0)
  })

  it('移除与判定按 assetId 走', () => {
    const picked = [pick('a1'), pick('a2', 'video')]
    expect(isPicked(picked, 'a2')).toBe(true)
    expect(removePicked(picked, 'a1').map((entry) => entry.assetId)).toEqual(['a2'])
  })
})

describe('批量管理勾选', () => {
  it('按点击顺序追加，重复点同一条是取消', () => {
    const first = toggleManaged([], pick('a1'))
    expect(first.rejected).toBeNull()
    const second = toggleManaged(first.managed, pick('a2'))
    expect(second.managed.map((entry) => entry.assetId)).toEqual(['a1', 'a2'])
    const removed = toggleManaged(second.managed, pick('a1'))
    expect(removed.managed.map((entry) => entry.assetId)).toEqual(['a2'])
  })

  it('上限是 MANAGE_MAX（100），放宽于加入画布的 12', () => {
    expect(MANAGE_MAX).toBe(100)
    expect(MANAGE_MAX).toBeGreaterThan(MAX_SELECTION)
    let managed: PickedItem[] = []
    for (let i = 0; i < MANAGE_MAX; i += 1) {
      managed = toggleManaged(managed, pick(`a${i}`)).managed
    }
    expect(managed).toHaveLength(MANAGE_MAX)
    const overflow = toggleManaged(managed, pick('a999'))
    expect(overflow.rejected).toBe('limit')
    expect(overflow.managed).toHaveLength(MANAGE_MAX)
  })

  it('移除勾选按 assetId 走', () => {
    const managed = [pick('a1'), pick('a2', 'video')]
    expect(removeManaged(managed, 'a1').map((entry) => entry.assetId)).toEqual(['a2'])
  })
})

describe('分页文案', () => {
  it('总页数至少 1 页', () => {
    expect(pageCount(0, 24)).toBe(1)
    expect(pageCount(24, 24)).toBe(1)
    expect(pageCount(25, 24)).toBe(2)
    expect(pageCount(120, 24)).toBe(5)
  })

  it('区间文案按页与总量算，空列表直说没有素材', () => {
    expect(rangeText(1, 24, 0)).toBe('暂无素材')
    expect(rangeText(1, 24, 120)).toBe('第 1-24 项 / 共 120 项')
    expect(rangeText(5, 24, 120)).toBe('第 97-120 项 / 共 120 项')
    // 越界页也要给出可读文案：起点夹到总量，不能出现"第 193-120 项"
    expect(rangeText(9, 24, 120)).toBe('第 120-120 项 / 共 120 项')
  })

  it('搜索词超过 100 个字符要当场拦下（不必先发一次注定失败的请求）', () => {
    expect(searchTooLong('x'.repeat(100))).toBe(false)
    expect(searchTooLong('x'.repeat(101))).toBe(true)
    // 按码点算：100 个汉字是 100 个字符，不是 100 个 UTF-16 码元
    expect(searchTooLong('字'.repeat(100))).toBe(false)
  })
})

describe('displayName：界面给的是显示名，不是带 UUID 的原名', () => {
  it('去掉前缀 UUID，保留人写的余量', () => {
    expect(displayName({ label: '9f2b6c1e4d8a4c3bb0e1d7a5f6c8b9a0-镜头封面.jpg', kind: 'image', created_at: '2026-11-01T08:30:00Z' }))
      .toBe('镜头封面.jpg')
    expect(displayName({ label: 'ab12cd34ef56ab78-第三集 片头.mp4', kind: 'video', created_at: '2026-11-01T08:30:00Z' }))
      .toBe('第三集 片头.mp4')
  })

  it('带连字符的标准 UUID 也去掉', () => {
    expect(displayName({ label: '7c1d0a2b-5e6f-47a8-b9c0-d1e2f3a4b5c6-旁白.wav', kind: 'audio', created_at: '2026-11-01T08:30:00Z' }))
      .toBe('旁白.wav')
  })

  it('整串都是机器名时退回「类型 · 时间」，不凭空造名字', () => {
    expect(displayName({ label: '7c1d0a2b5e6f47a8b9c0d1e2f3a4b5c6.png', kind: 'image', created_at: '2026-11-01T08:30:00Z' }))
      .toBe(`图片 · ${formatWhen('2026-11-01T08:30:00Z')}`)
    expect(displayName({ label: '', kind: 'video', created_at: '' })).toBe('视频')
  })

  it('正常文件名原样保留（不吞字、不改大小写）', () => {
    expect(displayName({ label: '海边日落分镜 01.png', kind: 'image', created_at: '2026-11-01T08:30:00Z' })).toBe('海边日落分镜 01.png')
    expect(displayName({ label: 'IMG_0042.JPG', kind: 'image', created_at: '2026-11-01T08:30:00Z' })).toBe('IMG_0042.JPG')
    // 路径只取最后一段
    expect(displayName({ label: '/tmp/uploads/封面.png', kind: 'image', created_at: '2026-11-01T08:30:00Z' })).toBe('封面.png')
  })

  it('勾选快照用的是显示名（已选栏/灯箱不暴露 UUID）', () => {
    const uuid = '9f2b6c1e4d8a4c3bb0e1d7a5f6c8b9a0-镜头封面.jpg'
    const picked = toPicked(item('a2', 'image', uuid))
    expect(picked?.label).toBe('镜头封面.jpg')
  })
})
