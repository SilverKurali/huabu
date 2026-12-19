import { describe, expect, it } from 'vitest'

import {
  RETRY_DELAYS_MS,
  describeConflictBackup,
  describeSaveStatus,
  nextRetryDelay,
  shouldWarnBeforeUnload,
} from './saveState'

describe('有界退避重试', () => {
  it('按 2s/5s/15s/30s/60s 递增', () => {
    expect([1, 2, 3, 4, 5].map(nextRetryDelay)).toEqual([2000, 5000, 15000, 30000, 60000])
    expect(RETRY_DELAYS_MS).toHaveLength(5)
  })

  it('超过上限后停止自动重试，交回用户手动重试', () => {
    expect(nextRetryDelay(RETRY_DELAYS_MS.length + 1)).toBeNull()
    expect(nextRetryDelay(99)).toBeNull()
  })

  it('第 0 次也能拿到首个延迟，负数不抛', () => {
    expect(nextRetryDelay(0)).toBe(2000)
    expect(nextRetryDelay(-3)).toBe(2000)
  })
})

describe('保存状态文案', () => {
  it('干净且已同步时显示已保存', () => {
    expect(describeSaveStatus({ dirty: false, saveStatus: 'saved', saveAttempts: 0 }))
      .toMatchObject({ text: '已保存', tone: 'ok', canRetry: false })
  })

  it('有编辑未落库时显示待保存，不能谎称已保存', () => {
    expect(describeSaveStatus({ dirty: true, saveStatus: 'saved', saveAttempts: 0 }))
      .toMatchObject({ text: '待保存', tone: 'warn' })
    expect(describeSaveStatus({ dirty: true, saveStatus: 'dirty', saveAttempts: 0 }))
      .toMatchObject({ text: '待保存' })
  })

  it('正在写时显示保存中，不显示已保存', () => {
    expect(describeSaveStatus({ dirty: true, saveStatus: 'saving', saveAttempts: 0 }))
      .toMatchObject({ text: '保存中…', tone: 'muted' })
  })

  it('失败时给出失败与重试次数，并提供重试入口', () => {
    expect(describeSaveStatus({ dirty: true, saveStatus: 'error', saveAttempts: 2 }))
      .toMatchObject({ text: '保存失败·第 2 次重试', tone: 'danger', canRetry: true })
  })

  it('自动重试停下后仍然提示失败并可手动重试', () => {
    expect(describeSaveStatus({ dirty: true, saveStatus: 'error', saveAttempts: 9 }))
      .toMatchObject({ text: '保存失败·自动重试已暂停', tone: 'danger', canRetry: true })
  })

  it('冲突需要单独处理，不显示成可重试的普通失败', () => {
    expect(describeSaveStatus({ dirty: true, saveStatus: 'conflict', saveAttempts: 0 }))
      .toMatchObject({ text: '版本冲突·待处理', tone: 'danger', canRetry: false })
  })
})

describe('离开页面前的提醒条件', () => {
  it('有未保存编辑、保存失败或冲突时提醒', () => {
    expect(shouldWarnBeforeUnload({ dirty: true, saveStatus: 'dirty' })).toBe(true)
    expect(shouldWarnBeforeUnload({ dirty: false, saveStatus: 'error' })).toBe(true)
    expect(shouldWarnBeforeUnload({ dirty: false, saveStatus: 'conflict' })).toBe(true)
  })

  it('已保存且无冲突时不打扰', () => {
    expect(shouldWarnBeforeUnload({ dirty: false, saveStatus: 'saved' })).toBe(false)
    expect(shouldWarnBeforeUnload({ dirty: false, saveStatus: 'saving' })).toBe(false)
  })
})

describe('冲突备份横幅要说实话', () => {
  it('以本地为准：只有真正保存成功且没有新编辑时才说成功', () => {
    const text = describeConflictBackup({
      resolution: 'keep-local', saveStatus: 'saved', dirty: false, saveError: '',
    })
    expect(text).toContain('保存成功')
  })

  it('以本地为准：正在写回服务器时不能说已成功', () => {
    const text = describeConflictBackup({
      resolution: 'keep-local', saveStatus: 'saving', dirty: true, saveError: '',
    })
    expect(text).toContain('正在写回服务器')
    expect(text).not.toContain('保存成功')
  })

  it('以本地为准：覆盖写入失败时给出原因且不能说成功', () => {
    const text = describeConflictBackup({
      resolution: 'keep-local', saveStatus: 'error', dirty: true, saveError: '无法连接服务器',
    })
    expect(text).toContain('写回服务器失败')
    expect(text).toContain('无法连接服务器')
    expect(text).not.toContain('保存成功')
  })

  it('以本地为准：保存成功但之后又改了，不能算完成', () => {
    const text = describeConflictBackup({
      resolution: 'keep-local', saveStatus: 'saved', dirty: true, saveError: '',
    })
    expect(text).toContain('又有新编辑尚未保存')
    expect(text).not.toContain('保存成功')
  })

  it('以本地为准：又冒出新的冲突时要重新选择', () => {
    const text = describeConflictBackup({
      resolution: 'keep-local', saveStatus: 'conflict', dirty: true, saveError: '',
    })
    expect(text).toContain('新的版本冲突')
    expect(text).not.toContain('保存成功')
  })

  it('载入服务器版本与未知状态各自用准确文字', () => {
    expect(describeConflictBackup({
      resolution: 'use-server', saveStatus: 'saved', dirty: false, saveError: '',
    })).toContain('已载入服务器版本')
    expect(describeConflictBackup({
      resolution: null, saveStatus: 'saved', dirty: false, saveError: '',
    })).not.toContain('已载入服务器版本')
  })
})
