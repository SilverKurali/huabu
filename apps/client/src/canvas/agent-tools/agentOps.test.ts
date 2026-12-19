/**
 * 混合 operations 的统一执行器：分派、`op_id` 去重、删除只产确认卡、
 * `ask_user` 只产提问卡、回执长度与费用提示。
 *
 * 这一层的价值全在"**不要把不该做的事做了**"：
 * - 同一个 `op_id` 第二次出现必须被挡（模型跨轮重发是常态，`delete_nodes` 重放是事故）；
 * - `asset_operator` 的 delete 只能变成一张确认卡，前端无权替用户点"确认"；
 * - `web_fetch` 由服务端执行，前端再抓一遍等于双倍流量 + 绕过服务端白名单。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  agentChat: vi.fn(),
  listLibrary: vi.fn(),
  fetchLibraryCatalog: vi.fn(),
  renameAsset: vi.fn(),
  updateAssetTags: vi.fn(),
}))

import { agentChat } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { agentTurn, nextToolRound, serverToolResults } from './agentTurn'
import {
  answerCostHint,
  duplicateTitleWarnings,
  executeAgentOps,
  isCanvasOp,
  shouldContinueWithTools,
  toToolResultsPayload,
} from './index'
import { buildAnswerMessage, missingRequired, parseQuestions } from './askUser'

const node = (id: string): CanvasNode => ({
  id,
  type: 'text',
  position: { x: 0, y: 0 },
  data: { kind: 'text', title: id, status: 'idle' },
})

beforeEach(() => {
  useCanvasStore.setState({ nodes: [node('a'), node('b')], edges: [], groups: [], canvasId: 'c' })
  vi.mocked(agentChat).mockReset()
})

describe('分派', () => {
  it('原有 5 个 op 原样交给调用方，一个字段都不改', async () => {
    const legacy = [
      { op: 'add_node', kind: 'text', title: 'x', op_id: 'l1' },
      { op: 'run', node_ids: ['a'] },
    ]
    const outcome = await executeAgentOps(legacy)
    expect(outcome.legacy).toEqual(legacy)
    expect(outcome.applied).toBe(0)
    expect(outcome.results).toHaveLength(0)
  })

  it('新画布 op 直接执行并计入 applied', async () => {
    const outcome = await executeAgentOps([
      { op: 'select_nodes', ids: ['a'] },
      { op: 'delete_nodes', ids: ['b'] },
      { op: 'get_canvas' },
    ])
    expect(outcome.results.map((r) => r.tool)).toEqual(['select_nodes', 'delete_nodes', 'get_canvas'])
    // 只有写 op 计数：select_nodes 也算写（它改选中态）
    expect(outcome.applied).toBe(2)
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['a'])
  })

  it('web_fetch 被拒并说明"服务端执行"', async () => {
    const outcome = await executeAgentOps([{ op: 'web_fetch', url: 'https://example.com' }])
    expect(outcome.results).toHaveLength(0)
    expect(outcome.blocked.join()).toContain('服务端')
    expect(outcome.toolResults).toHaveLength(0)
  })

  it('坏数据不炸：非对象、缺 op 都进 blocked', async () => {
    const outcome = await executeAgentOps([null, 42, { ids: [] }, { op: 'nope' }])
    expect(outcome.blocked.length).toBe(4)
    expect(outcome.blocked.join()).toContain('不认识的操作')
  })

  it('非数组输入安全返回空结果', async () => {
    for (const raw of [null, undefined, 'x', {}, 7]) {
      const outcome = await executeAgentOps(raw)
      expect(outcome.results).toEqual([])
      expect(outcome.blocked).toEqual([])
    }
  })

  it('单轮最多 40 条', async () => {
    const ops = Array.from({ length: 45 }, () => ({ op: 'get_canvas' }))
    const outcome = await executeAgentOps(ops)
    expect(outcome.results).toHaveLength(40)
  })

  it('一条失败不影响后面（失败原因也进回执）', async () => {
    const outcome = await executeAgentOps([
      { op: 'delete_nodes', ids: ['no-such'] },
      { op: 'select_nodes', ids: ['a'] },
    ])
    expect(outcome.results[0].ok).toBe(false)
    expect(outcome.results[1].ok).toBe(true)
    expect(outcome.blocked.length).toBe(1)
  })
})

describe('op_id 去重', () => {
  it('同一轮里重复的 op_id 只执行一次', async () => {
    const outcome = await executeAgentOps([
      { op: 'delete_nodes', ids: ['a'], op_id: 'x' },
      { op: 'delete_nodes', ids: ['b'], op_id: 'x' },
    ])
    expect(outcome.results).toHaveLength(1)
    expect(outcome.blocked.join()).toContain('幂等保护')
    // 第二次没执行，所以 b 还在
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['b'])
  })

  it('跨轮重复由调用方传进来的 seenOpIds 挡住', async () => {
    const seen = new Set<string>(['x'])
    const outcome = await executeAgentOps([{ op: 'delete_nodes', ids: ['a'], op_id: 'x' }], {
      seenOpIds: seen,
    })
    expect(outcome.results).toHaveLength(0)
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
  })

  it('执行过的 op_id 会写回调用方的集合', async () => {
    const seen = new Set<string>()
    await executeAgentOps([{ op: 'select_nodes', ids: ['a'], op_id: 'k1' }], { seenOpIds: seen })
    expect([...seen]).toEqual(['k1'])
  })
})

describe('素材 op', () => {
  it('delete 只产确认卡，绝不自己删', async () => {
    const outcome = await executeAgentOps([
      { op: 'asset_operator', action: 'delete', asset_id: 'asset-1', confirm: true, op_id: 'd1' },
    ])
    expect(outcome.pendingDeletes).toEqual([{ opId: 'd1', assetId: 'asset-1' }])
    expect(outcome.results[0].ok).toBe(false)
    expect(outcome.results[0].summary).toContain('还没有执行')
    expect(outcome.results[0].summary).toContain('不要重复发送')
  })

  it('delete 缺 asset_id 被拒', async () => {
    const outcome = await executeAgentOps([{ op: 'asset_operator', action: 'delete' }])
    expect(outcome.pendingDeletes).toEqual([])
    expect(outcome.blocked.join()).toContain('asset_id')
  })

  it('非 delete 的素材动作交给 assetOps 执行', async () => {
    const { fetchLibraryCatalog } = await import('@/api/client')
    vi.mocked(fetchLibraryCatalog).mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      page_size: 20,
    } as never)
    const outcome = await executeAgentOps([{ op: 'asset_operator', action: 'list' }])
    expect(outcome.results[0].tool).toBe('asset_operator')
    expect(fetchLibraryCatalog).toHaveBeenCalled()
  })
})

describe('ask_user', () => {
  it('只产出提问卡，不进回执（等用户回答，不是工具结果）', async () => {
    const outcome = await executeAgentOps([
      {
        op: 'ask_user',
        questions: [{ field: 'ratio', title: '什么比例？', type: 'radio', options: ['9:16', '16:9'] }],
      },
    ])
    expect(outcome.questions).toHaveLength(1)
    expect(outcome.questions[0].field).toBe('ratio')
    expect(outcome.toolResults).toHaveLength(0)
    expect(shouldContinueWithTools(outcome)).toBe(false)
  })

  it('同字段的重复提问只留一条', async () => {
    const outcome = await executeAgentOps([
      { op: 'ask_user', questions: [{ field: 'f', title: 't', type: 'input' }] },
      { op: 'ask_user', questions: [{ field: 'f', title: 't2', type: 'input' }] },
    ])
    expect(outcome.questions).toHaveLength(1)
  })

  it('没有有效问题时报错而不是空卡', async () => {
    const outcome = await executeAgentOps([{ op: 'ask_user', questions: [{ title: 'x' }] }])
    expect(outcome.questions).toEqual([])
    expect(outcome.blocked.join()).toContain('ask_user')
  })

  it('parseQuestions 丢掉缺字段项、保留选项类', () => {
    const questions = parseQuestions([
      { field: 'a', title: 'A', type: 'input' },
      { title: '没有 field', type: 'input' },
      { field: 'b', title: 'B', type: 'radio', options: ['x'] },
      'garbage',
    ])
    expect(questions.map((q) => q.field)).toEqual(['a', 'b'])
  })

  it('必填没答时不能提交，答案拼成标准前缀消息', () => {
    const questions = parseQuestions([{ field: 'a', title: 'A', type: 'input', required: true }])
    expect(missingRequired(questions, {})).toEqual(['a'])
    expect(missingRequired(questions, { a: 'x' })).toEqual([])
    const message = buildAnswerMessage(questions, { a: 'x' })
    expect(message.startsWith('【追问回答】')).toBe(true)
    expect(message).toContain('x')
  })

  it('未答的题写"未回答"，让模型按默认值继续', () => {
    const message = buildAnswerMessage(
      parseQuestions([{ field: 'a', title: 'A', type: 'input' }]),
      {},
    )
    expect(message).toContain('未回答')
  })
})

describe('回执与循环控制', () => {
  it('toToolResultsPayload 截到 8 条并只留四个字段', async () => {
    const outcome = await executeAgentOps(
      Array.from({ length: 12 }, () => ({ op: 'get_canvas' })),
    )
    const payload = toToolResultsPayload(outcome.toolResults)
    expect(payload).toHaveLength(8)
    expect(Object.keys(payload[0]).sort()).toEqual(['ok', 'op_id', 'summary', 'tool'])
  })

  it('有回执才继续跑模型', async () => {
    const withResult = await executeAgentOps([{ op: 'get_canvas' }])
    expect(shouldContinueWithTools(withResult)).toBe(true)
    const empty = await executeAgentOps([])
    expect(shouldContinueWithTools(empty)).toBe(false)
  })

  it('费用提示区分免费与积分', () => {
    expect(answerCostHint(0)).toContain('免费')
    expect(answerCostHint(undefined)).toContain('免费')
    expect(answerCostHint(2)).toBe('回答后将再调用一次模型（约 2 积分）')
    // 不足 1 积分时向上取整到 1：写"约 0.5 积分"比实际收费更难解释
    expect(answerCostHint(0.5)).toContain('约 1 积分')
  })

  it('isCanvasOp 只认 10 个画布 op', () => {
    expect(isCanvasOp('get_nodes')).toBe(true)
    expect(isCanvasOp('asset_operator')).toBe(false)
    expect(isCanvasOp('run')).toBe(false)
  })
})

describe('agentTurn 薄封装', () => {
  it('把 tool_results / tool_round / ask_round 原样透传', async () => {
    vi.mocked(agentChat).mockResolvedValue({
      reply: 'ok',
      operations: [],
      raw: null,
      wallet: 'free',
      credit_cost: 0,
      paid_credits_left: 0,
      free_credits_left: 3,
    } as never)
    await agentTurn({
      message: 'hi',
      model_id: 'm',
      history: [],
      nodes: [],
      tool_results: [{ tool: 'get_canvas', ok: true, summary: 's' }],
      tool_round: 1,
      ask_round: 0,
    })
    // 直接按 `agentChat` 的真实入参类型断言：这三个字段现在写在签名里
    // （实现的 `JSON.stringify(body)` 一直在发，只是签名漏了）
    const body = vi.mocked(agentChat).mock.calls[0][0]
    expect(body.tool_results).toEqual([{ tool: 'get_canvas', ok: true, summary: 's' }])
    expect(body.tool_round).toBe(1)
    expect(body.ask_round).toBe(0)
  })

  it('serverToolResults 容忍脏字段、最多 8 条', () => {
    const reply = {
      reply: '',
      operations: [],
      raw: null,
      wallet: 'free',
      credit_cost: 0,
      paid_credits_left: 0,
      free_credits_left: 0,
      tool_results: [
        { tool: 'web_fetch', ok: true, summary: '抓到了' },
        { tool: 'web_fetch', summary: '没有 tool 名也要能处理' },
        null,
        'x',
        ...Array.from({ length: 10 }, () => ({ tool: 'web_fetch', ok: false, summary: 'y' })),
      ],
    }
    const results = serverToolResults(reply as never)
    expect(results.length).toBeLessThanOrEqual(8)
    expect(results[0]).toEqual({ tool: 'web_fetch', ok: true, summary: '抓到了' })
    expect(results[1]).toEqual({ tool: 'web_fetch', ok: true, summary: '没有 tool 名也要能处理' })
  })

  it('nextToolRound 把"没下一轮"安全折成 0', () => {
    expect(nextToolRound({ next_tool_round: 2 } as never)).toBe(2)
    expect(nextToolRound({ next_tool_round: 2.7 } as never)).toBe(2)
    for (const value of [0, -1, undefined, null, Number.NaN, '2']) {
      expect(nextToolRound({ next_tool_round: value } as never)).toBe(0)
    }
  })
})

describe('撞名提醒（add_node 同名 title）', () => {
  it('已有同名节点时给出提示，并告诉模型该改用哪个 op', () => {
    const warnings = duplicateTitleWarnings(
      [{ op: 'add_node', title: '封面' }],
      ['开场口播', '封面'],
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('封面')
    expect(warnings[0]).toContain('set_prompt')
    expect(warnings[0]).toContain('rename_nodes')
  })

  it('不撞名时不打扰；非 add_node 一律不看 title', () => {
    expect(duplicateTitleWarnings([{ op: 'add_node', title: '新封面' }], ['封面'])).toEqual([])
    expect(duplicateTitleWarnings([{ op: 'rename_nodes', title: '封面' }], ['封面'])).toEqual([])
    expect(duplicateTitleWarnings([{ op: 'add_node' }], ['封面'])).toEqual([])
    expect(duplicateTitleWarnings([{ op: 'add_node', title: '   ' }], ['   '])).toEqual([])
  })

  it('同一轮里自己重复建同名节点也算撞（第二次起提醒）', () => {
    const warnings = duplicateTitleWarnings(
      [
        { op: 'add_node', title: '封面' },
        { op: 'add_node', title: '封面' },
      ],
      [],
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('封面')
  })
})
