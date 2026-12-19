import { describe, expect, it } from 'vitest'

import { clipOperationBlocks, createClipOperationLock } from './clipOperation'

describe('clipOperationBlocks：按钮禁用与入口 guard 共用同一张表', () => {
  it('没有任何操作在进行时，一切放行', () => {
    for (const action of ['plan', 'adopt', 'film', 'manual', 'choose-srt', 'close'] as const) {
      expect(clipOperationBlocks(null, action)).toBe(false)
    }
  })

  it('有操作在进行时，其余入口一律挡住（包括同一个入口的连点）', () => {
    for (const current of ['reading', 'plan', 'manual', 'adopt', 'film', 'reconcile', 'claim'] as const) {
      for (const action of ['plan', 'adopt', 'film', 'manual', 'choose-srt'] as const) {
        expect(clipOperationBlocks(current, action)).toBe(true)
      }
      expect(clipOperationBlocks(current, current)).toBe(true)
    }
  })

  it('关窗：只在会往服务端写入的操作进行中才挡（那些操作关窗会丢结果）', () => {
    for (const writing of ['manual', 'adopt', 'film', 'claim'] as const) {
      expect(clipOperationBlocks(writing, 'close')).toBe(true)
    }
    for (const readOnly of ['reading', 'plan', 'reconcile'] as const) {
      expect(clipOperationBlocks(readOnly, 'close')).toBe(false)
    }
  })
})

describe('createClipOperationLock：同步锁，不靠 React 状态更新', () => {
  it('连点两次只有第一次拿到；别的操作在持有期间拿不到', () => {
    const seen: (string | null)[] = []
    const lock = createClipOperationLock((current) => seen.push(current))

    const releaseAdopt = lock.tryAcquire('adopt')
    expect(releaseAdopt).toBeTypeOf('function')
    expect(lock.tryAcquire('adopt')).toBeNull()
    expect(lock.tryAcquire('manual')).toBeNull()
    expect(lock.current()).toBe('adopt')

    releaseAdopt!()
    expect(lock.current()).toBeNull()
    expect(lock.tryAcquire('manual')).toBeTypeOf('function')
    expect(seen).toEqual(['adopt', null, 'manual'])
  })

  it('每次获取拿到的是自己的释放句柄：旧那次的迟到 finally 关不掉后来的操作', () => {
    const lock = createClipOperationLock(() => undefined)
    const staleRelease = lock.tryAcquire('reading')!
    staleRelease()
    const liveRelease = lock.tryAcquire('reading')!

    // 被打断的那次读取这时才走到 finally
    staleRelease()
    expect(lock.current()).toBe('reading')
    expect(lock.tryAcquire('plan')).toBeNull()

    liveRelease()
    expect(lock.current()).toBeNull()
  })

  it('同一个句柄重复调用不会误伤后续获取', () => {
    const lock = createClipOperationLock(() => undefined)
    const first = lock.tryAcquire('plan')!
    first()
    const second = lock.tryAcquire('film')!
    first()
    expect(lock.current()).toBe('film')
    second()
  })
})
