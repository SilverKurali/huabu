import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearNodeFailure,
  getNodeFailure,
  resetNodeFailures,
  setNodeFailure,
  sourceFailureHint,
  subscribeNodeFailures,
} from './nodeFailure'

describe('nodeFailure：节点上的失败原因', () => {
  beforeEach(() => {
    resetNodeFailures()
  })

  it('写入上游原文后能读到人话原因与动作', () => {
    setNodeFailure('n1', { message: null, code: 'video_queue_full' })
    expect(getNodeFailure('n1')).toEqual({
      kind: 'retry-later',
      reason: '上游繁忙（排队已满），稍等几分钟再点一次生成即可',
      action: '等几分钟后再提交一次，不用改参数。',
      // 详情层：只有码时也标出来，卡片的 title 用它（第一行仍是中文原因）
      detail: '错误码：video_queue_full',
    })
  })

  it('具体码优先于 message：码是我们写的结论，不被供应商长句改写', () => {
    setNodeFailure('n1', { message: 'invalid api key', code: 'video_queue_full' })
    expect(getNodeFailure('n1')?.kind).toBe('retry-later')
    // 原文没丢，进详情层
    expect(getNodeFailure('n1')?.detail).toContain('invalid api key')
  })

  it('两者都没有时用调用方给的兜底文案', () => {
    setNodeFailure('n1', {}, '任务成功但没有返回产物')
    expect(getNodeFailure('n1')).toMatchObject({
      kind: 'unknown',
      reason: '任务成功但没有返回产物',
    })
  })

  it('显式 action / fallback 覆盖规则表（只有"任务查不到"这类非上游错误用）', () => {
    setNodeFailure('n1', {
      message: '这个任务在服务端已经查不到了（可能被清理，或换了账号登录）',
      fallback: '这个任务在服务端已经查不到了（可能被清理，或换了账号登录）',
      action: '到「任务中心」看看这条任务的记录；需要的话重新生成一次。',
    })
    expect(getNodeFailure('n1')).toEqual({
      kind: 'unknown',
      // 没有 fallback 时会退成「生成失败，请稍后重试」——"查不到"这条出路就丢了
      reason: '这个任务在服务端已经查不到了（可能被清理，或换了账号登录）',
      action: '到「任务中心」看看这条任务的记录；需要的话重新生成一次。',
      detail: '上游原文：这个任务在服务端已经查不到了（可能被清理，或换了账号登录）',
    })
  })

  it('同一句原因重复写不通知订阅者（对账一拍一拍打时不该重渲染）', () => {
    const listener = vi.fn()
    const stop = subscribeNodeFailures(listener)
    setNodeFailure('n1', { code: 'video_queue_full' })
    setNodeFailure('n1', { code: 'video_queue_full' })
    // 前两次分类结果与详情层完全一样 → 只有第一次通知
    expect(listener).toHaveBeenCalledTimes(1)
    // 第三次多了上游原文：第一行不变，但详情层变了（卡片 title 要更新）→ 再通知一次
    setNodeFailure('n1', { code: 'video_queue_full', message: 'video queue is full, please retry later' })
    expect(listener).toHaveBeenCalledTimes(2)
    expect(getNodeFailure('n1')?.reason).toBe('上游繁忙（排队已满），稍等几分钟再点一次生成即可')
    expect(getNodeFailure('n1')?.detail).toContain('video queue is full')
    // 同样的输入再来一次：仍旧不再通知
    setNodeFailure('n1', { code: 'video_queue_full', message: 'video queue is full, please retry later' })
    expect(listener).toHaveBeenCalledTimes(2)
    stop()
  })

  it('原因变了就通知', () => {
    const listener = vi.fn()
    const stop = subscribeNodeFailures(listener)
    setNodeFailure('n1', { code: 'video_queue_full' })
    setNodeFailure('n1', { message: 'invalid api key' })
    expect(listener).toHaveBeenCalledTimes(2)
    expect(getNodeFailure('n1')?.kind).toBe('fix-needed')
    stop()
  })

  it('快照引用稳定：同一个节点两次读取拿到同一个对象', () => {
    setNodeFailure('n1', { code: 'video_queue_full' })
    expect(getNodeFailure('n1')).toBe(getNodeFailure('n1'))
  })

  it('不同节点互不影响', () => {
    setNodeFailure('n1', { code: 'video_queue_full' })
    setNodeFailure('n2', { message: 'invalid api key' })
    expect(getNodeFailure('n1')?.kind).toBe('retry-later')
    expect(getNodeFailure('n2')?.kind).toBe('fix-needed')
  })

  it('清掉之后就查不到了，并通知一次', () => {
    const listener = vi.fn()
    const stop = subscribeNodeFailures(listener)
    setNodeFailure('n1', { code: 'video_queue_full' })
    clearNodeFailure('n1')
    expect(getNodeFailure('n1')).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(2)
    // 再清一次不再通知（没有记录可清）
    clearNodeFailure('n1')
    expect(listener).toHaveBeenCalledTimes(2)
    stop()
  })

  it('空 nodeId 不写入（防调用方把 undefined 传进来占一个 key）', () => {
    setNodeFailure('', { code: 'video_queue_full' })
    expect(getNodeFailure('')).toBeUndefined()
  })

  it('连线提示按分类给建议，不再一律说"重新生成"', () => {
    setNodeFailure('n1', { code: 'video_queue_full' })
    expect(sourceFailureHint('n1')).toBe('上游失败，等一会再点一次即可')
    setNodeFailure('n2', { message: 'invalid api key' })
    expect(sourceFailureHint('n2')).toBe('上游失败，先改配置或换模型')
    setNodeFailure('n3', { message: '看不懂的错误' })
    expect(sourceFailureHint('n3')).toBe('上游失败，可以再试一次；反复失败请找管理员')
    // 本机没有记录（刷新过、或在别的设备上失败的）
    expect(sourceFailureHint('n404')).toBe('上游失败，可以再试一次；反复失败请找管理员')
  })

  it('reset 清空表但不清订阅者', () => {
    const listener = vi.fn()
    const stop = subscribeNodeFailures(listener)
    setNodeFailure('n1', { code: 'video_queue_full' })
    listener.mockClear()
    resetNodeFailures()
    expect(getNodeFailure('n1')).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(1)
    // 清空后订阅仍然有效
    setNodeFailure('n1', { message: 'invalid api key' })
    expect(listener).toHaveBeenCalledTimes(2)
    stop()
  })
})
