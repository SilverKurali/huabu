/**
 * `turnLock`：跨组件卸载的"这一轮在跑"锁。
 *
 * 这些测试锁的是**生命周期**，不是 UI：`busy` 一旦退化成组件本地 state，
 * 切 tab（SidePanel 卸载 AgentPanel）就会丢，用户能并行两轮、双扣积分。
 * 所以这里既验"抢锁/解锁"的语义，也验僵尸兜底与 token 归属。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  STALE_TURN_MS,
  beginTurn,
  endTurn,
  isTurnRunning,
  releaseTurn,
  resetTurnLocks,
  subscribeTurnLock,
  turnKeyOf,
} from './turnLock'

beforeEach(() => {
  resetTurnLocks()
})
afterEach(() => {
  vi.useRealTimers()
  resetTurnLocks()
})

describe('turnKeyOf', () => {
  it('画布 id 为空时落到同一个默认槽位（新画布还没落库）', () => {
    expect(turnKeyOf('')).toBe('default')
    expect(turnKeyOf(null)).toBe('default')
    expect(turnKeyOf(undefined)).toBe('default')
    expect(turnKeyOf('canvas-1')).toBe('canvas-1')
  })
})

describe('抢锁 / 解锁', () => {
  it('同一画布同一时刻只能有一轮：第二次 beginTurn 返回 null', () => {
    const first = beginTurn('c1')
    expect(first).not.toBeNull()
    expect(isTurnRunning('c1')).toBe(true)
    expect(beginTurn('c1')).toBeNull()
    expect(isTurnRunning('c1')).toBe(true)
  })

  it('不同画布互不阻塞（各自都能跑一轮）', () => {
    expect(beginTurn('c1')).not.toBeNull()
    expect(beginTurn('c2')).not.toBeNull()
    expect(isTurnRunning('c1')).toBe(true)
    expect(isTurnRunning('c2')).toBe(true)
  })

  it('解锁后可以再抢', () => {
    const token = beginTurn('c1')!
    expect(endTurn('c1', token)).toBe(true)
    expect(isTurnRunning('c1')).toBe(false)
    expect(beginTurn('c1')).not.toBeNull()
  })

  it('只有持有者能解锁：别人的 token 不放锁', () => {
    const token = beginTurn('c1')!
    const other = beginTurn('c2')!
    expect(endTurn('c1', other)).toBe(false)
    expect(isTurnRunning('c1')).toBe(true)
    expect(endTurn('c1', token)).toBe(true)
  })

  it('上一轮的 finally 不能解掉下一轮的锁（僵尸释放后重开新轮）', () => {
    vi.useFakeTimers()
    const stale = beginTurn('c1')!
    // 僵尸兜底把锁放掉，用户重开一轮拿到新 token
    vi.advanceTimersByTime(STALE_TURN_MS + 1)
    expect(isTurnRunning('c1')).toBe(false)
    const fresh = beginTurn('c1')!
    expect(fresh).not.toBe(stale)
    // 老那轮这时候才跑到 finally
    expect(endTurn('c1', stale)).toBe(false)
    expect(isTurnRunning('c1')).toBe(true)
    expect(endTurn('c1', fresh)).toBe(true)
  })

  it('repeat endTurn 只生效一次', () => {
    const token = beginTurn('c1')!
    expect(endTurn('c1', token)).toBe(true)
    expect(endTurn('c1', token)).toBe(false)
  })
})

describe('僵尸兜底（崩了不能永久卡住）', () => {
  it('锁活过 STALE_TURN_MS 自动释放，并通知订阅者', () => {
    vi.useFakeTimers()
    const listener = vi.fn()
    subscribeTurnLock(listener)
    beginTurn('c1')
    expect(isTurnRunning('c1')).toBe(true)
    listener.mockClear()
    vi.advanceTimersByTime(STALE_TURN_MS + 1)
    expect(isTurnRunning('c1')).toBe(false)
    expect(listener).toHaveBeenCalled()
  })

  it('兜底定时器被节流时，isTurnRunning 自己也会把僵尸清掉', () => {
    vi.useFakeTimers()
    beginTurn('c1')
    // 只推进时间、不跑定时器（模拟后台标签页被节流）
    vi.setSystemTime(Date.now() + STALE_TURN_MS + 1)
    expect(isTurnRunning('c1')).toBe(false)
    // 清掉之后能立刻重新抢
    expect(beginTurn('c1')).not.toBeNull()
  })

  it('releaseTurn 可以强制释放（「新对话」按钮用）', () => {
    beginTurn('c1')
    releaseTurn('c1')
    expect(isTurnRunning('c1')).toBe(false)
  })
})

describe('订阅', () => {
  it('抢锁与解锁都通知订阅者，退订后不再通知', () => {
    const listener = vi.fn()
    const off = subscribeTurnLock(listener)
    const token = beginTurn('c1')!
    expect(listener).toHaveBeenCalledTimes(1)
    endTurn('c1', token)
    expect(listener).toHaveBeenCalledTimes(2)
    off()
    beginTurn('c1')
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('resetTurnLocks 只清锁，不动订阅者连接', () => {
    const listener = vi.fn()
    subscribeTurnLock(listener)
    beginTurn('c1')
    listener.mockClear()
    resetTurnLocks()
    expect(isTurnRunning('c1')).toBe(false)
    // 还挂着的组件必须继续收得到通知，否则测试会变成"静默不更新"的假绿
    beginTurn('c1')
    expect(listener).toHaveBeenCalled()
  })
})
