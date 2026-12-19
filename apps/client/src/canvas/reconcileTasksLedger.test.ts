/**
 * 加载后对账的**账本**：去重、余额、接管权、脏标记。
 *
 * 这几件事单独看都很小，错起来都很贵：
 * - 去重：一次加载会触发两次对账（显式 + 看门狗挂载扫），同一个任务被两个循环
 *   同时轮询就是双倍请求、双份写回；
 * - 余额：终态写回后必须重取余额（退款/补扣就发生在那一下），但 `refreshBalances()`
 *   只是 GET，**它自己不写 store** —— 取回来不落库等于没刷；
 * - 合并：一批任务同轮收终态只该刷一次，20 个任务刷 20 次是 20 个并发请求；
 * - 接管权：面板正在轮询的任务，对账不许插手（否则面板会因为 taskId 被清而提前收工，
 *   连带丢掉余额刷新与结算警告）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getTask, refreshBalances, type TaskDto } from '@/api/client'
import { reconcileLoadedTasks, resetReconcileState } from '@/canvas/reconcileTasks'
import { claimTaskPoll, isTaskPolled, releaseTaskPoll, resetTaskPollLeases, taskPollLeaseCount } from '@/task/taskPollLease'
import { useTaskStore } from '@/task/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  // 没身份时 `canvasBinding()` 返回 null，`stillOwns` 会走"仍然无绑定"那条分支 ——
  // 那样世代/画布这两半永远进不去，正是 r2-qa M10 打出"零覆盖"的原因。
  currentIdentity: () => ({ server: 'http://test:8000', userId: 'user-a' }),
}))

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  getTask: vi.fn(),
  refreshBalances: vi.fn(),
}))

function node(id: string, patch: Partial<CanvasNode['data']>): CanvasNode {
  return {
    id, type: 'image', position: { x: 0, y: 0 },
    data: { kind: 'image', title: id, status: 'idle', ...patch },
  }
}

function task(status: TaskDto['status'], extra: Partial<TaskDto> = {}): TaskDto {
  return {
    id: 't', status, error_code: null, error_message: null, asset_id: null, credit_cost: 0, ...extra,
  }
}

function setup(nodes: CanvasNode[]) {
  useCanvasStore.setState({
    nodes, edges: [], canvasId: 'c1', groups: [], dirty: false, models: [], credits: 0, freeCredits: 0,
  })
}

const data = (id: string) => useCanvasStore.getState().nodes.find((n) => n.id === id)!.data

beforeEach(() => {
  vi.useFakeTimers()
  resetTaskPollLeases()
  // 余额标记是跨用例泄漏源：上一个用例写过终态就会置 true，留着会让"只刷一次"
  // 的断言在别的用例里失真。不能靠"所有用例都把 inFlight 跑空"来当隔离。
  resetReconcileState()
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
  vi.mocked(getTask).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 1, freeCredits: 0, freeWallet: null })
})

describe('对账去重：同一个任务只发一次轮询', () => {
  it('两次重叠的扫描（显式对账 + 看门狗挂载扫）对同一任务只发一次 getTask', async () => {
    setup([node('n-dedupe', { status: 'queued', taskId: 't-dedupe' })])
    // 先挂住：两次扫描都停在这个任务上，第二次必须让位
    let settle!: (value: TaskDto) => void
    vi.mocked(getTask).mockReturnValue(new Promise<TaskDto>((res) => { settle = res }) as never)

    reconcileLoadedTasks({ pollMs: 5 })
    reconcileLoadedTasks({ pollMs: 5 })

    await vi.advanceTimersByTimeAsync(0)
    expect(getTask).toHaveBeenCalledTimes(1)
    expect(getTask).toHaveBeenCalledWith('t-dedupe')

    // 收尾：让这个循环真的退出，别把模块级的 inFlight 留给后面的用例
    settle(task('failed'))
    await vi.runAllTimersAsync()
  })

  it('任务收终态释放接管权：之后重新扫描可以再接管同一个 taskId', async () => {
    setup([node('n-lease', { status: 'queued', taskId: 't-lease' })])
    vi.mocked(getTask).mockResolvedValue(task('succeeded', { asset_id: 'a1' }))
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(isTaskPolled('t-lease')).toBe(false)
    expect(taskPollLeaseCount()).toBe(0)
  })
})

describe('对账让位给正在轮询的面板', () => {
  it('面板已接管的任务：对账不轮询、不写节点', async () => {
    setup([node('n-owned', { status: 'queued', taskId: 't-owned' })])
    vi.mocked(getTask).mockResolvedValue(task('succeeded', { asset_id: 'panel-owned' }))
    claimTaskPoll('t-owned')

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()

    expect(getTask).not.toHaveBeenCalled()
    expect(data('n-owned').assetId).toBeUndefined()
    expect(data('n-owned').status).toBe('queued')
  })

  it('面板用自己那个 token 交还之后，对账接手同一个 taskId 并把终态写完', async () => {
    setup([node('n-hand', { status: 'queued', taskId: 't-hand' })])
    vi.mocked(getTask).mockResolvedValue(task('succeeded', { asset_id: 'a2' }))

    // 1) 面板先接管（这就是 `PromptPanel.pollTask` 开头那一下）
    const panelLease = claimTaskPoll('t-hand')!
    // 2) 面板还在轮询期间，对账必须让位：不发请求、不写节点
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(getTask).not.toHaveBeenCalled()
    expect(data('n-hand').status).toBe('queued')

    // 3) 面板卸载/收工，用**自己的 token** 交还（走真接口，不是清表）
    expect(releaseTaskPoll('t-hand', panelLease)).toBe(true)
    expect(isTaskPolled('t-hand')).toBe(false)

    // 4) 对账接手同一个 taskId，写完终态并自己释放接管权
    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()
    expect(getTask).toHaveBeenCalledTimes(1)
    expect(getTask).toHaveBeenCalledWith('t-hand')
    expect(data('n-hand').status).toBe('succeeded')
    expect(data('n-hand').assetId).toBe('a2')
    expect(data('n-hand').taskId).toBeUndefined()
    expect(taskPollLeaseCount()).toBe(0)
  })
})

describe('余额：合并刷新，且必须真的落库', () => {
  it('3 个任务同轮收终态：余额只刷一次', async () => {
    setup([
      node('n-b1', { status: 'queued', taskId: 't-b1' }),
      node('n-b2', { status: 'queued', taskId: 't-b2' }),
      node('n-b3', { status: 'queued', taskId: 't-b3' }),
    ])
    vi.mocked(getTask).mockImplementation(async (id: string) => task('succeeded', { asset_id: `a-${id}` }))

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()

    expect(data('n-b1').status).toBe('succeeded')
    expect(data('n-b3').status).toBe('succeeded')
    expect(refreshBalances).toHaveBeenCalledTimes(1)
  })

  it('刷新到的余额会写进 store（不是取回来就扔掉）', async () => {
    setup([node('n-apply', { status: 'queued', taskId: 't-apply' })])
    vi.mocked(getTask).mockResolvedValue(task('succeeded', { asset_id: 'a1' }))
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 30, freeCredits: 5, freeWallet: null })

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()

    expect(useCanvasStore.getState().credits).toBe(30)
    expect(useCanvasStore.getState().freeCredits).toBe(5)
  })

  it('期间已有更晚的余额写入：迟到的快照不覆盖它', async () => {
    setup([node('n-stale', { status: 'queued', taskId: 't-stale' })])
    vi.mocked(getTask).mockResolvedValue(task('succeeded', { asset_id: 'a1' }))
    vi.mocked(refreshBalances).mockImplementation(async () => {
      // 请求在飞的这段时间里，另一条路径（面板/生成回执）写入了更新的余额
      useCanvasStore.getState().setBalances(99, 0, null)
      return { credits: 30, freeCredits: 5, freeWallet: null }
    })

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()

    expect(useCanvasStore.getState().credits).toBe(99)
  })
})

describe('脏标记：只有真的变了才算改动', () => {
  it('真改了产物：节点标脏（对账结果需要被保存）', async () => {
    setup([node('n-dirty', { status: 'queued', taskId: 't-dirty' })])
    vi.mocked(getTask).mockResolvedValue(task('succeeded', { asset_id: 'a1' }))
    expect(useCanvasStore.getState().dirty).toBe(false)

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()

    expect(useCanvasStore.getState().dirty).toBe(true)
    expect(data('n-dirty').assetId).toBe('a1')
  })
})

describe('失败原因：对账独自收终态时必须把上游原因写出来', () => {
  /**
   * 场景就是这次真实漏掉的那条：加载时对账先 claim 了任务，用户随后展开节点，
   * 面板 `claimTaskPoll` 拿到 null 就不再轮询 —— 终态只有对账一个人处理。
   * 如果对账只把节点从 queued 改成 failed，画布上就只剩"失败"两个字。
   */
  it('failed 终态：通知里带上服务端原始原因与错误码', async () => {
    setup([node('n-reason', { status: 'queued', taskId: 't-reason' })])
    vi.mocked(getTask).mockResolvedValue(
      task('failed', { error_code: 'upstream_busy', error_message: 'video queue is full, please retry later' }),
    )

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()

    expect(data('n-reason').status).toBe('failed')
    const notice = useTaskStore.getState().notices.find((n) => n.id === 't-reason')
    expect(notice).toBeDefined()
    expect(notice!.status).toBe('failed')
    expect(notice!.errorMessage).toBe('video queue is full, please retry later')
    expect(notice!.errorCode).toBe('upstream_busy')
  })

  it('通知里已有面板写过的失败信息：对账仍只保存服务端原文', async () => {
    setup([node('n-reason2', { status: 'queued', taskId: 't-reason2' })])
    vi.mocked(getTask).mockResolvedValue(
      task('failed', { error_code: null, error_message: 'rate limit exceeded' }),
    )
    useTaskStore.setState({
      notices: [{
        id: 't-reason2', nodeId: 'n-reason2', nodeTitle: 'n-reason2', modelId: '',
        status: 'running', createdAt: 1,
      }],
      drawerOpen: false,
      activeId: null,
    })

    reconcileLoadedTasks({ pollMs: 5 })
    await vi.runAllTimersAsync()

    const notice = useTaskStore.getState().notices.find((n) => n.id === 't-reason2')!
    expect(notice.status).toBe('failed')
    expect(notice.errorMessage).toBe('rate limit exceeded')
    // 服务端没给错误码：通知里保持 undefined，不是空串
    expect(notice.errorCode).toBeUndefined()
  })
})

describe('归属判定的另一半：画布世代变了就零写入', () => {
  /**
   * `stillOwns` 有两个条件：① 节点还在且 `taskId` 相等（有 `poll-guard` 守面板那侧）；
   * ② **绑定没变**（会话 / 画布 / 保存世代 / 画布世代）。r2-qa 的 M10 变异把整个
   * `stillOwns` 换成 `return true` 时 21 passed / 0 failed —— 说明 ② 这半句当时
   * 一条用例都没守。这一组补的就是它，而且两个用例都**只让 ② 不成立**：节点还在、
   * `taskId` 一字未改，唯一的差别是世代或画布变了。
   *
   * ⚠ 断言口径（gate3 §7.6）：**"零写入"必须先有独立证据证明写者已经结束，再断言
   * 没写。** `taskPollLeaseCount()===0` 不算证据 —— 无论写没写，`finally` 都会归还
   * 租约，两边都成立。这里用两条真证据：
   *   1. `getTask` 恰好被调 1 次（写者真的跑过，不是"压根没开始"）；
   *   2. 把"装配后状态"推进到循环走完（有限的 `advanceTimersByTimeAsync`），
   *      并断言 `updateNodeData` / 通知写入的 **spy 调用次数为 0**。
   * 变异验证要求：删掉末尾那行租约断言后，本组在 `isSameBinding ≡ true` 下**仍然红**，
   * 且红在"写入了"上（不是红在租约上）。
   *
   * 「任务属于另一张画布」那一条**单独一个文件**（`reconcileTasksBinding.test.ts`）：
   * 本文件里 A 的 `getTask` 实现会调 `loadFromServer()` 唤醒看门狗，看门狗订阅 store，
   * 会在后继用例的 `setState` 里抢先扫描、占住接管权 —— 用例之间会互相偷跑。
   */
  function snapshot(id: string): string {
    return JSON.stringify(data(id))
  }

  /**
   * 装上"写没写"的三个探针（`updateNodeData` + 任务通知的 add/update）。
   *
   * 用 spy 而不是只看最终数据：数据相同也可能是"写了一模一样的值"，而这里要证明的
   * 是**一次都没写**。调用方负责 `restore()`。
   */
  function spyWrites() {
    const canvas = useCanvasStore.getState()
    const tasks = useTaskStore.getState()
    const updateNodeData = vi.spyOn(canvas, 'updateNodeData')
    const addNotice = vi.spyOn(tasks, 'add')
    const updateNotice = vi.spyOn(tasks, 'update')
    return {
      updateNodeData,
      addNotice,
      updateNotice,
      restore: () => {
        updateNodeData.mockRestore()
        addNotice.mockRestore()
        updateNotice.mockRestore()
      },
    }
  }

  /**
   * 等写者**真的结束**，再让调用方去断言"没写"（gate3 §7.6 的口径）。
   *
   * 为什么不能只推进固定步数：写回是"微任务 + 有限次定时器"的混合，跑整文件时前面
   * 用例留下的挂件会让同一个用例慢几拍 —— 固定步数不够时，"零写入"与"还没轮到写"
   * 长得一模一样，变异下就会假绿（这个坑实测踩过两次）。
   *
   * 判据用**租约归还**：`finally` 无条件归还，与"写没写"无关，所以它是"写者已结束"
   * 的独立证据。**反过来，它不能当"没写"的证据** —— 写不写都会归零。
   * 有限步推进（画布上可能挂着看门狗心跳，绝不能用 `runAllTimersAsync()`）。
   */
  async function waitWriterDone(): Promise<void> {
    for (let i = 0; i < 40 && taskPollLeaseCount() > 0; i++) {
      await vi.advanceTimersByTimeAsync(5)
    }
    expect(taskPollLeaseCount()).toBe(0)
  }

  it('A：回执迟到，其间画布世代 +1（同一张图、同一节点、同一 taskId）→ 零写入', async () => {
    setup([node('n-late', { status: 'queued', taskId: 't-late' })])
    const before = snapshot('n-late')
    const spy = spyWrites()
    // 让看门狗"看不见"这张画布：前面用例留下的看门狗会在 `setup()` 之后就抢走
    // `t-late` 的接管权（它订阅了 store），那样本用例调的对账会 `claimTaskPoll`
    // 失败直接返回，测的就不是"归属判定"了（实测踩到过：租约始终 1、`getTask` 零调用）。
    const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      // 回执在飞期间发生一次"装载"：canvasEpoch +1。故意让新状态与旧状态在**节点层面**
      // 完全一致（同 canvas_id、同节点 id、同 task_id、同状态），这样唯一能让写回被
      // 拦下的就只剩世代比较 —— 若靠"画布 id 变了"才拦下，这条用例等于没测世代。
      vi.mocked(getTask).mockImplementation(async () => {
        useCanvasStore.getState().loadFromServer({
          canvas_id: 'c1',
          name: '测试画布',
          version: 3,
          viewport: { x: 0, y: 0, zoom: 1 },
          nodes: [{
            id: 'n-late', kind: 'image', title: 'n-late', x: 0, y: 0,
            status: 'queued', params: {}, task_id: 't-late',
          }],
          edges: [],
          groups: [],
        })
        return task('succeeded', { asset_id: 'late-asset' })
      })

      reconcileLoadedTasks({ pollMs: 5 })
      // 先证明写者已结束（独立证据），再断言"没写" —— 顺序反了就是假绿
      await waitWriterDone()

      // 真证据 1：写者确实跑过（否则"没写"可能只是没跑）
      expect(getTask).toHaveBeenCalledTimes(1)
      expect(getTask).toHaveBeenCalledWith('t-late')
      // 真证据 2：一次写都没有（变异下这两行就是红的落点）
      expect(spy.updateNodeData).not.toHaveBeenCalled()
      expect(spy.addNotice).not.toHaveBeenCalled()
      expect(spy.updateNotice).not.toHaveBeenCalled()

      expect(snapshot('n-late')).toBe(before)
      expect(data('n-late').status).toBe('queued')
      expect(data('n-late').taskId).toBe('t-late')
      expect(useCanvasStore.getState().dirty).toBe(false)
      expect(useTaskStore.getState().notices).toHaveLength(0)
    } finally {
      vis.mockRestore()
      spy.restore()
    }
  })

})
