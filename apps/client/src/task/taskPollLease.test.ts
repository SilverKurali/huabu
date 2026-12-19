/**
 * 轮询接管权（`task/taskPollLease.ts`）的语义。
 *
 * 存在理由：一个排队中的任务同时被面板轮询和加载后对账盯着时，谁先写回终态谁"赢"，
 * 输的那一方按设计立刻收工 —— 于是它该做的事（刷新余额、写结算警告、翻译上游错误）
 * 就没人做了。接管权把"谁负责这个任务"变成一件显式的事：面板优先，对账让位。
 */

import { beforeEach, describe, expect, it } from 'vitest'

import {
  claimTaskPoll,
  isTaskPolled,
  releaseTaskPoll,
  resetTaskPollLeases,
  taskPollLeaseCount,
} from './taskPollLease'

beforeEach(() => {
  resetTaskPollLeases()
})

describe('任务轮询接管权', () => {
  it('同一个任务只允许一个接管者：第二次接管拿到 null', () => {
    const first = claimTaskPoll('task-1')
    expect(first).not.toBeNull()
    expect(claimTaskPoll('task-1')).toBeNull()
    expect(isTaskPolled('task-1')).toBe(true)
  })

  it('不同任务互不影响', () => {
    expect(claimTaskPoll('task-1')).not.toBeNull()
    expect(claimTaskPoll('task-2')).not.toBeNull()
    expect(taskPollLeaseCount()).toBe(2)
  })

  it('token 不匹配时不释放：别人的管辖区不归你解', () => {
    const mine = claimTaskPoll('task-1')!
    const other = Symbol('other')
    expect(releaseTaskPoll('task-1', other)).toBe(false)
    expect(isTaskPolled('task-1')).toBe(true)
    expect(releaseTaskPoll('task-1', mine)).toBe(true)
    expect(isTaskPolled('task-1')).toBe(false)
  })

  it('释放之后别人可以重新接管（任务重跑/面板重开）', () => {
    const mine = claimTaskPoll('task-1')!
    releaseTaskPoll('task-1', mine)
    const again = claimTaskPoll('task-1')
    expect(again).not.toBeNull()
    expect(again).not.toBe(mine)
  })

  it('重复释放只生效一次，且不会解掉别人的接管', () => {
    const first = claimTaskPoll('task-1')!
    releaseTaskPoll('task-1', first)
    const second = claimTaskPoll('task-1')!
    expect(releaseTaskPoll('task-1', first)).toBe(false)
    expect(isTaskPolled('task-1')).toBe(true)
    expect(releaseTaskPoll('task-1', second)).toBe(true)
  })

  it('空 taskId 不接管（避免把"没有任务"登记成一个任务）', () => {
    expect(claimTaskPoll('')).toBeNull()
    expect(taskPollLeaseCount()).toBe(0)
  })
})
