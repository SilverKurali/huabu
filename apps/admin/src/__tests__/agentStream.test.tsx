import fs from 'node:fs'

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import Agent from '../pages/Agent'
import type { ModelRow } from '../api'

/**
 * 管理 Agent 的流式输出（SSE）改造。
 *
 * 这里**不 mock `streamAgentChat`**：要真跑 api.ts 里的 SSE 解析器，
 * 只把最外层的 `fetch` 换掉。这样才能覆盖到"帧被 chunk 切断 / \r\n\r\n 与 \n\n 两种
 * 分隔 / 多行 data: / 流结束没有空行收尾"这些真实世界里一定会遇到的坑。
 */

const TEXT_MODEL: ModelRow = {
  uid: 'm-text',
  id: 'gpt-4o-mini',
  provider: 'p1',
  provider_name: 'Agnes',
  display_name: 'GPT-4o mini',
  kind: 'text',
  credit_rate: 5,
  supports_reference: false,
  enabled: true,
  cost_unit: 'per_1m_token',
}

const api = vi.hoisted(() => ({
  getModels: vi.fn(),
  agentChat: vi.fn(),
  // 会话列表 / 提案相关：本文件不关心，但必须挡住真实 fetch，否则会打到真后端
  listAgentSessions: vi.fn(),
  getAgentSessionMessages: vi.fn(),
  deleteAgentSession: vi.fn(),
  confirmProposal: vi.fn(),
  getProposal: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  // 只覆盖具体函数，streamAgentChat 保留真实实现
  return { ...actual, ...api }
})

/** 手工控制的 SSE 响应流：测试自己决定什么时候吐下一个 chunk、什么时候结束 */
function controlledSse() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c
    },
  })
  const enc = new TextEncoder()
  return {
    stream,
    push(text: string) {
      ctrl.enqueue(enc.encode(text))
    },
    close() {
      ctrl.close()
    },
  }
}

function sseResponse(stream: ReadableStream<Uint8Array>): Response {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (k: string) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null),
    },
    body: stream,
    text: async () => '',
  } as unknown as Response
}

function jsonResponse(status: number, body: string): Response {
  return {
    ok: false,
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    body: null,
    text: async () => body,
  } as unknown as Response
}

function frame(event: string, data: unknown, sep = '\n\n'): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}${sep}`
}

/** 把当前这一批 chunk 灌进去，并让 reader.read() 的微任务链在 act 里跑完 */
async function pump(fn: () => void) {
  await act(async () => {
    fn()
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))
  })
}

async function askAndWaitForBubble(text = '把售价调成 20') {
  render(<Agent />)
  await screen.findByText(/GPT-4o mini/)
  fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: text } })
  fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
}

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  api.getModels.mockResolvedValue([TEXT_MODEL])
  api.listAgentSessions.mockResolvedValue([])
  api.getProposal.mockRejectedValue(new Error('no proposal'))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('管理 Agent：流式输出', () => {
  it('逐字增长：先看到部分文本，done 到达后整条消息以 done.reply 为准', async () => {
    const sse = controlledSse()
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(sse.stream))
    vi.stubGlobal('fetch', fetchMock)

    await askAndWaitForBubble()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(screen.getByTestId('agent-streaming')).toBeInTheDocument()

    // round_start 的帧故意在两处切断：一帧跨 chunk、一帧用 \r\n\r\n 分隔
    await pump(() => {
      sse.push('event: round_start\r\ndata: {"rou')
      sse.push('nd":0}\r\n\r\n')
    })

    // 第一段增量：此时气泡里只该有这几个字，最终消息还没落
    await pump(() => {
      sse.push(frame('delta', { text: '今天平台' }))
    })
    expect(await screen.findByText('今天平台')).toBeInTheDocument()
    expect(screen.getByTestId('agent-streaming')).toBeInTheDocument()

    // 第二段增量（这一帧被切成两半）
    await pump(() => {
      sse.push('event: delta\ndata: {"te')
      sse.push('xt":"一切正常"}\n\n')
    })
    expect(await screen.findByText('今天平台一切正常')).toBeInTheDocument()

    // answer 轮结束 + done：done.reply 与增量拼出来的文本**不同**，证明用的是服务端的
    await pump(() => {
      sse.push(frame('round_end', { round: 0, kind: 'answer' }))
      sse.push(frame('done', { session_id: 's-1', reply: '今天平台一切正常（终稿：3 单待审）', proposal: null }))
      sse.close()
    })

    expect(await screen.findByText('今天平台一切正常（终稿：3 单待审）')).toBeInTheDocument()
    // 临时气泡收工，不会和最终消息重复
    await waitFor(() => expect(screen.queryByTestId('agent-streaming')).not.toBeInTheDocument())
    expect(screen.queryByText('今天平台一切正常')).not.toBeInTheDocument()
    // 全程不该走非流式接口
    expect(api.agentChat).not.toHaveBeenCalled()

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/api/admin/agent/chat/stream')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toMatchObject({ message: '把售价调成 20', model_id: 'm-text' })
  })

  it('round_end.kind=tool：那一轮是模型内部 JSON，整轮丢弃，界面不出现内部调用', async () => {
    const sse = controlledSse()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(sse.stream)))

    await askAndWaitForBubble('待审的充值有哪些')
    await waitFor(() => expect(screen.getByTestId('agent-streaming')).toBeInTheDocument())

    // 真实后端是逐字吐这条 JSON 的，round_end 要 2 秒后才定性：期间一个字都不能上屏
    await pump(() => {
      sse.push(frame('round_start', { round: 0 }))
      sse.push(frame('delta', { text: '{"tool"' }))
    })
    expect(await screen.findByText('正在查询数据…')).toBeInTheDocument()
    expect(screen.queryByText(/"tool"/)).not.toBeInTheDocument()

    await pump(() => {
      sse.push(frame('delta', { text: ': "query.us' }))
      sse.push(frame('delta', { text: 'ers","args":{"page":1}}' }))
    })
    expect(screen.queryByText(/query\.users/)).not.toBeInTheDocument()
    // 气泡里只有占位提示（Agent 标签 + 正在查询数据…），没有任何模型文本
    expect(screen.getByTestId('agent-streaming').textContent).not.toContain('tool')

    await pump(() => {
      sse.push(frame('round_end', { round: 0, kind: 'tool' }))
      sse.push(frame('tool', { tool: 'query.users', ok: true }))
    })
    // round_end 确认是工具轮：整轮丢弃，只剩"正在查询数据…"
    expect(await screen.findByText('正在查询数据…')).toBeInTheDocument()
    expect(screen.queryByText(/query\.users/)).not.toBeInTheDocument()

    await pump(() => {
      sse.push(frame('round_start', { round: 1 }))
      sse.push(frame('delta', { text: '有 3 笔待审充值' }))
      sse.push(frame('round_end', { round: 1, kind: 'answer' }))
      sse.push(frame('done', { reply: '有 3 笔待审充值', proposal: null }))
      sse.close()
    })

    expect(await screen.findByText('有 3 笔待审充值')).toBeInTheDocument()
    expect(screen.queryByText(/query\.users/)).not.toBeInTheDocument()
    expect(screen.queryByText(/"tool"/)).not.toBeInTheDocument()
    expect(api.agentChat).not.toHaveBeenCalled()
  })

  it('以 { 开头的答案轮：round_end 定性 answer 后整轮放行，不因抑制丢内容', async () => {
    const sse = controlledSse()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(sse.stream)))

    await askAndWaitForBubble('把结果按 JSON 给我')
    await waitFor(() => expect(screen.getByTestId('agent-streaming')).toBeInTheDocument())

    await pump(() => {
      sse.push(frame('round_start', { round: 0 }))
      sse.push(frame('delta', { text: '{"total":' }))
    })
    // 抑制期间不显示半个 JSON
    // 气泡里只有占位提示（Agent 标签 + 正在查询数据…），没有任何模型文本
    expect(screen.getByTestId('agent-streaming').textContent).not.toContain('tool')

    await pump(() => {
      sse.push(frame('delta', { text: ' 3}' }))
      sse.push(frame('round_end', { round: 0, kind: 'answer' }))
      sse.push(frame('done', { reply: '{"total": 3}', proposal: null }))
      sse.close()
    })
    expect(await screen.findByText('{"total": 3}')).toBeInTheDocument()
    expect(api.agentChat).not.toHaveBeenCalled()
  })

  it('fetch 抛错时静默回落 agentChat，用户看到的仍是正常回复', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    api.agentChat.mockResolvedValue({ reply: '降级路径照常回答', proposal: null })

    await askAndWaitForBubble('今天怎么样')

    expect(await screen.findByText('降级路径照常回答')).toBeInTheDocument()
    await waitFor(() => expect(api.agentChat).toHaveBeenCalledTimes(1))
    expect(api.agentChat.mock.calls[0][0]).toMatchObject({ message: '今天怎么样', model_id: 'm-text' })
    // 降级时不该留下一个半截的流式气泡，也不该报错
    expect(screen.queryByTestId('agent-streaming')).not.toBeInTheDocument()
    expect(screen.queryByText(/流式/)).not.toBeInTheDocument()
  })

  it('/chat/stream 非 200（比如后端还没上这个路由）也回落 agentChat', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse(404, '{"detail":{"code":"not_found","message":"Not Found"}}'),
      ),
    )
    api.agentChat.mockResolvedValue({ reply: '404 之后照常回答', proposal: null })

    await askAndWaitForBubble('今天怎么样')

    expect(await screen.findByText('404 之后照常回答')).toBeInTheDocument()
    await waitFor(() => expect(api.agentChat).toHaveBeenCalledTimes(1))
  })

  it('多行 data: 与没有空行收尾的尾帧也能解析出 done', async () => {
    const sse = controlledSse()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(sse.stream)))

    await askAndWaitForBubble('一句话')
    await waitFor(() => expect(screen.getByTestId('agent-streaming')).toBeInTheDocument())

    await pump(() => {
      // done 的 JSON 被拆成两行 data:（中间在 token 边界处换行，拼回去仍是合法 JSON）
      sse.push('event: done\ndata: {"reply":"尾帧兜底成功",\ndata: "proposal":null}\n')
      // 注意结尾只有一个 \n，没有空行 —— 帧其实还没闭合，靠流结束兜底
      sse.close()
    })

    expect(await screen.findByText('尾帧兜底成功')).toBeInTheDocument()
    expect(api.agentChat).not.toHaveBeenCalled()
  })

  it('session 事件在 round_start 之前：会话立刻挂上，下一句带 session_id 续聊', async () => {
    const sse = controlledSse()
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(sse.stream))
    vi.stubGlobal('fetch', fetchMock)

    await askAndWaitForBubble('第一句')
    await waitFor(() => expect(screen.getByTestId('agent-streaming')).toBeInTheDocument())

    await pump(() => {
      sse.push(frame('session', { session_id: 's-77', streamed: true }))
      sse.push(frame('round_start', { round: 0 }))
      sse.push(frame('delta', { text: '第一句的回答' }))
      sse.push(frame('round_end', { round: 0, kind: 'answer' }))
      sse.push(frame('done', { session_id: 's-77', reply: '第一句的回答', proposal: null }))
      sse.close()
    })
    expect(await screen.findByText('第一句的回答')).toBeInTheDocument()
    // 会话一建好就刷历史列表，不必等 done
    await waitFor(() => expect(api.listAgentSessions.mock.calls.length).toBeGreaterThan(1))

    // 第二句：新的流，请求体里应该带上 session_id（续聊而不是又开一个会话）
    const sse2 = controlledSse()
    fetchMock.mockResolvedValue(sseResponse(sse2.stream))
    fireEvent.change(screen.getByLabelText('给管理 Agent 的话'), { target: { value: '第二句' } })
    fireEvent.click(screen.getByRole('button', { name: /发\s*送/ }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await pump(() => {
      sse2.push(frame('round_start', { round: 0 }))
      sse2.push(frame('done', { session_id: 's-77', reply: '第二句的回答', proposal: null }))
      sse2.close()
    })
    expect(await screen.findByText('第二句的回答')).toBeInTheDocument()
    const second = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body)) as {
      session_id?: string
    }
    expect(second.session_id).toBe('s-77')
  })

  it('流内 error 事件：显示错误，不再回落（避免同一句话问两遍）', async () => {
    const sse = controlledSse()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(sse.stream)))

    await askAndWaitForBubble('今天怎么样')
    await waitFor(() => expect(screen.getByTestId('agent-streaming')).toBeInTheDocument())

    await pump(() => {
      sse.push(frame('round_start', { round: 0 }))
      sse.push(frame('delta', { text: '正在看' }))
      sse.push(frame('error', { code: 'upstream_error', message: '上游模型超时，请稍后重试' }))
      sse.close()
    })

    expect(await screen.findByText('上游模型超时，请稍后重试')).toBeInTheDocument()
    expect(api.agentChat).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByTestId('agent-streaming')).not.toBeInTheDocument())
  })
  it('流式期间气泡每次长出新字都跟着滚到底，用户往上翻就不再抢滚动条', async () => {
    const scrollSpy = vi.fn()
    const proto = Element.prototype as unknown as { scrollIntoView?: (arg?: unknown) => void }
    const original = proto.scrollIntoView
    proto.scrollIntoView = scrollSpy

    try {
      const sse = controlledSse()
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(sse.stream)))

      await askAndWaitForBubble('今天怎么样')
      await waitFor(() => expect(screen.getByTestId('agent-streaming')).toBeInTheDocument())

      await pump(() => {
        sse.push(frame('round_start', { round: 0 }))
        sse.push(frame('delta', { text: '今天平台' }))
      })
      expect(await screen.findByText('今天平台')).toBeInTheDocument()
      await waitFor(() => expect(scrollSpy).toHaveBeenCalled())
      const afterFirst = scrollSpy.mock.calls.length

      // 用户自己往上翻（内层滚动容器把气泡推到视野之外）：之后不该再抢滚动条
      const bubble = screen.getByTestId('agent-streaming')
      const spy = vi
        .spyOn(bubble, 'getBoundingClientRect')
        .mockReturnValue({ top: -5000, bottom: -4900, height: 100 } as DOMRect)
      await pump(() => {
        document.dispatchEvent(new Event('scroll'))
      })
      await pump(() => {
        sse.push(frame('delta', { text: '一切正常' }))
      })
      expect(await screen.findByText('今天平台一切正常')).toBeInTheDocument()
      expect(scrollSpy.mock.calls.length).toBe(afterFirst)
      spy.mockRestore()
    } finally {
      if (original) proto.scrollIntoView = original
      else delete proto.scrollIntoView
    }
  })

  it('流式光标只有一个，且不因尾随换行/空白单独占一行（用户报的"两个光标、两行"）', async () => {
    const sse = controlledSse()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(sse.stream)))

    await askAndWaitForBubble('孙悟空是谁')
    await waitFor(() => expect(screen.getByTestId('agent-streaming')).toBeInTheDocument())

    // 真实模型经常先吐一段再换行（多段落回答 / 工具轮前后），这里就是要复现的那种结尾
    await pump(() => {
      sse.push(frame('round_start', { round: 0 }))
      sse.push(frame('delta', { text: '正在处理孙悟空这个问题\n' }))
    })

    // 等这一帧真的贴上屏（tail 换行在 DOM 里是文本节点的一部分）
    await waitFor(() =>
      expect(screen.getByTestId('agent-streaming').textContent).toContain('正在处理孙悟空这个问题'),
    )
    const bubble = screen.getByTestId('agent-streaming')
    const text = bubble.textContent ?? ''
    // ① 光标只能有一个：重复渲染会出现两个 ▍
    expect((text.match(/▍/g) ?? []).length).toBe(1)
    // ② 光标必须紧跟最后一个可见字符：前面是换行/空白就说明它被挤到了下一行（"它是两行"的根因）
    const beforeCaret = text.slice(text.lastIndexOf('▍') - 1, text.lastIndexOf('▍'))
    expect(beforeCaret).not.toMatch(/\s/)
    // ③ 光标只能是行内元素：inline-block 会在折行点/尾随空白处自成一行
    // vitest 的 cwd 就是 apps/admin（同 themeBuild.test.ts 的写法）
    const css = fs.readFileSync('src/index.css', 'utf8')
    const caretRule = css.match(/\.agent-caret\s*\{[^}]*\}/)?.[0] ?? ''
    expect(caretRule).toMatch(/display:\s*inline\s*;/)
    expect(caretRule).not.toMatch(/display:\s*inline-block/)
    // ④ 光标紧贴文本、后面没有别的东西（视觉上只有一个）
    const caretEl = bubble.querySelector('.agent-caret')
    expect(caretEl).not.toBeNull()
    expect(caretEl?.nextSibling).toBeNull()
    expect(bubble.querySelectorAll('.agent-caret').length).toBe(1)

    // ⑤ 输入框聚焦时不再画气泡光标：否则和原生插入光标并排 = 用户看到的"两个光标"
    fireEvent.focus(screen.getByLabelText('给管理 Agent 的话'))
    await waitFor(() =>
      expect(screen.getByTestId('agent-streaming').querySelector('.agent-caret')).toBeNull(),
    )
    fireEvent.blur(screen.getByLabelText('给管理 Agent 的话'))
    await waitFor(() =>
      expect(screen.getByTestId('agent-streaming').querySelector('.agent-caret')).not.toBeNull(),
    )
  })
})
