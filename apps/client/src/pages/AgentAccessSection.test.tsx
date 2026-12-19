import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AgentAccessSection,
  buildAgentCommands,
  DEFAULT_PLUGIN_PATH,
  defaultPluginPath,
  detectShell,
  pluginDownloadUrl,
  holdPluginKeyPlaintext,
  maskPluginKey,
  readPluginKeyPlaintext,
} from './AgentAccessSection'

const mocks = vi.hoisted(() => ({
  listPluginKeys: vi.fn(),
  issuePluginKey: vi.fn(),
  rotatePluginKey: vi.fn(),
  revokePluginKey: vi.fn(),
}))

vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>()
  return {
    ...actual,
    getServerBase: () => 'http://api.test:8000',
    listPluginKeys: () => mocks.listPluginKeys(),
    issuePluginKey: () => mocks.issuePluginKey(),
    rotatePluginKey: () => mocks.rotatePluginKey(),
    revokePluginKey: (id: string) => mocks.revokePluginKey(id),
  }
})

const BASE = 'http://api.test:8000'
const PLAINTEXT = 'hb_live_0123456789abcdef'
const KEY_META = {
  id: 'k1',
  prefix: 'hb_live_01',
  created_at: '2026-11-30T02:00:00Z',
  last_used_at: null,
}

const writeText = vi.fn()

beforeEach(() => {
  mocks.listPluginKeys.mockReset()
  mocks.issuePluginKey.mockReset()
  mocks.rotatePluginKey.mockReset()
  mocks.revokePluginKey.mockReset()
  // 明文是模块级内存变量，测试之间必须清掉，否则会互相污染
  holdPluginKeyPlaintext(null)
  writeText.mockReset()
  writeText.mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  })
})

describe('Agent 接入分区', () => {
  it('没有 key 时只给一个「生成我的 key」按钮', async () => {
    mocks.listPluginKeys.mockResolvedValue([])
    render(<AgentAccessSection />)

    const button = await screen.findByTestId('aa-generate')
    expect(button).toHaveTextContent('生成我的 key')
    // 没有 key 时不出现命令块，避免用户复制到占位 key 才发现不对
    expect(screen.queryByTestId('aa-cli')).toBeNull()
    expect(screen.queryByTestId('aa-rotate')).toBeNull()
  })

  it('生成后立刻显示明文与两种可复制命令', async () => {
    mocks.listPluginKeys.mockResolvedValue([])
    mocks.issuePluginKey.mockResolvedValue({ created: true, key: PLAINTEXT, meta: KEY_META })
    render(<AgentAccessSection />)

    fireEvent.click(await screen.findByTestId('aa-generate'))

    expect(await screen.findByTestId('aa-key-value')).toHaveTextContent(PLAINTEXT)
    expect(readPluginKeyPlaintext()).toBe(PLAINTEXT)

    const { cli, mcp } = buildAgentCommands(PLAINTEXT, BASE)
    expect(screen.getByTestId('aa-cli').textContent).toBe(cli)
    expect(screen.getByTestId('aa-mcp').textContent).toBe(mcp)
    expect(cli).toBe(
      `HUABU_KEY=${PLAINTEXT} HUABU_BASE_URL=${BASE} node ${DEFAULT_PLUGIN_PATH} canvas list`,
    )
    expect(mcp).toContain('"command": "node"')
    expect(mcp).toContain(DEFAULT_PLUGIN_PATH)
    expect(mcp).toContain('"HUABU_KEY": "hb_live_0123456789abcdef"')
    expect(screen.getByText(/明文只显示这一次/)).toBeInTheDocument()
  })

  it('三种终端各给一套能直接跑的语法（POSIX 的 VAR=值 在 Windows 上无效）', () => {
    const bashCmd = buildAgentCommands(PLAINTEXT, BASE, defaultPluginPath('bash'), 'bash').cli
    expect(bashCmd).toBe(
      `HUABU_KEY=${PLAINTEXT} HUABU_BASE_URL=${BASE} node ~/Downloads/huabu-plugin.mjs canvas list`,
    )

    const ps = buildAgentCommands(PLAINTEXT, BASE, defaultPluginPath('powershell'), 'powershell')
    expect(ps.cli).toBe(
      `$env:HUABU_KEY="${PLAINTEXT}"; $env:HUABU_BASE_URL="${BASE}"; ` +
        'node "$env:USERPROFILE\\Downloads\\huabu-plugin.mjs" canvas list',
    )
    // MCP 里的路径也要跟着平台走，否则 Windows 客户端解析不到文件
    expect(ps.mcp).toContain('$env:USERPROFILE')

    const cmd = buildAgentCommands(PLAINTEXT, BASE, defaultPluginPath('cmd'), 'cmd')
    expect(cmd.cli).toBe(
      `set "HUABU_KEY=${PLAINTEXT}" && set "HUABU_BASE_URL=${BASE}" && ` +
        'node "%USERPROFILE%\\Downloads\\huabu-plugin.mjs" canvas list',
    )
  })

  it('UA 猜默认壳：Windows 给 PowerShell，其余给 bash', () => {
    expect(detectShell('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('powershell')
    expect(detectShell('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')).toBe('bash')
    expect(detectShell('Mozilla/5.0 (X11; Linux x86_64)')).toBe('bash')
  })

  it('切到 Windows 后命令框立刻换成 PowerShell 语法', async () => {
    mocks.listPluginKeys.mockResolvedValue([KEY_META])
    render(<AgentAccessSection />)
    await screen.findByTestId('aa-cli')
    // 没有明文时用占位串，仍然要把语法换掉
    fireEvent.click(screen.getByTestId('aa-shell-powershell'))
    expect(screen.getByTestId('aa-cli').textContent).toContain('$env:HUABU_KEY=')
    fireEvent.click(screen.getByTestId('aa-shell-cmd'))
    expect(screen.getByTestId('aa-cli').textContent).toContain('set "HUABU_KEY=')
    fireEvent.click(screen.getByTestId('aa-shell-bash'))
    expect(screen.getByTestId('aa-cli').textContent).toContain('HUABU_KEY=')
  })

  it('换账号后上一账号的明文必须取不到（模块级单例要按身份校验）', () => {
    const b64 = (o: object) =>
      btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
    const jwt = (sub: string) => `${b64({ alg: 'none' })}.${b64({ sub })}.sig`

    localStorage.setItem('huabu_token', jwt('user-a'))
    holdPluginKeyPlaintext(PLAINTEXT)
    expect(readPluginKeyPlaintext()).toBe(PLAINTEXT)

    // 同一窗口里 A 登出、B 登录：B 绝不能看到 A 的明文
    localStorage.setItem('huabu_token', jwt('user-b'))
    expect(readPluginKeyPlaintext()).toBeNull()

    // 再切回 A 也不会"复活"——已经丢弃了
    localStorage.setItem('huabu_token', jwt('user-a'))
    expect(readPluginKeyPlaintext()).toBeNull()

    localStorage.removeItem('huabu_token')
  })

  it('先给下载入口：插件唯一来源是服务端，命令用 node + 下载落点', async () => {
    mocks.listPluginKeys.mockResolvedValue([])
    render(<AgentAccessSection />)

    const link = await screen.findByTestId('aa-download')
    expect(link).toHaveAttribute('href', `${BASE}/download/huabu-plugin.mjs`)
    expect(link).toHaveAttribute('download')
    // 服务地址必须单独显示：用户把命令粘到别的机器时要能一眼确认连的是哪
    expect(screen.getByTestId('aa-base-url')).toHaveTextContent(BASE)
  })

  it('下载地址的斜杠不会拼出双斜杠', () => {
    expect(pluginDownloadUrl(`${BASE}/`)).toBe(`${BASE}/download/huabu-plugin.mjs`)
    expect(pluginDownloadUrl(BASE)).toBe(`${BASE}/download/huabu-plugin.mjs`)
  })

  it('幂等命中（created:false 无明文）时只显示掩码并说明原因', async () => {
    mocks.listPluginKeys.mockResolvedValue([])
    mocks.issuePluginKey.mockResolvedValue({ created: false, key: null, meta: KEY_META })
    render(<AgentAccessSection />)

    fireEvent.click(await screen.findByTestId('aa-generate'))

    expect(await screen.findByTestId('aa-key-value')).toHaveTextContent('hb_live_01••••••••')
    expect(screen.getByText(/服务端不再回显明文/)).toBeInTheDocument()
    expect(readPluginKeyPlaintext()).toBeNull()
  })

  it('复制走 navigator.clipboard 并给出「已复制」反馈', async () => {
    mocks.listPluginKeys.mockResolvedValue([])
    mocks.issuePluginKey.mockResolvedValue({ created: true, key: PLAINTEXT, meta: KEY_META })
    render(<AgentAccessSection />)

    fireEvent.click(await screen.findByTestId('aa-generate'))
    await screen.findByTestId('aa-key-value')
    const { cli } = buildAgentCommands(PLAINTEXT, BASE)
    fireEvent.click(screen.getByTestId('aa-copy-cli'))

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(cli))
    expect(await screen.findByText('已复制')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('aa-copy-mcp'))
    const { mcp } = buildAgentCommands(PLAINTEXT, BASE)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(mcp))
  })

  it('已有 key 只显示掩码，明文不落盘', async () => {
    mocks.listPluginKeys.mockResolvedValue([KEY_META])
    render(<AgentAccessSection />)

    const value = await screen.findByTestId('aa-key-value')
    expect(value.textContent).toBe('hb_live_01••••••••')
    expect(maskPluginKey('hb_live_01')).toBe('hb_live_01••••••••')
    // 明文没有出现在内存，也没有出现在任何 localStorage 槽里
    expect(readPluginKeyPlaintext()).toBeNull()
    expect(value.textContent).not.toContain(PLAINTEXT)
    for (let i = 0; i < localStorage.length; i += 1) {
      const stored = localStorage.getItem(localStorage.key(i) ?? '') ?? ''
      expect(stored).not.toContain(PLAINTEXT)
    }
    // 没有明文时「显示」不可用，用户不会以为能看到旧 key
    expect(screen.getByTestId('aa-toggle')).toBeDisabled()
    expect(screen.getByTestId('aa-rotate')).toBeInTheDocument()
    expect(screen.getByTestId('aa-revoke')).toBeInTheDocument()
  })

  it('重新生成走二次确认，取消不发请求', async () => {
    mocks.listPluginKeys.mockResolvedValue([KEY_META])
    render(<AgentAccessSection />)

    fireEvent.click(await screen.findByTestId('aa-rotate'))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('重新生成 key？')).toBeInTheDocument()
    expect(within(dialog).getByText(/旧 key 会立即失效/)).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(mocks.rotatePluginKey).not.toHaveBeenCalled()
    // 取消之后仍显示原掩码
    expect(screen.getByTestId('aa-key-value').textContent).toBe('hb_live_01••••••••')
  })

  it('确认重新生成后调用接口并展示新明文', async () => {
    mocks.listPluginKeys.mockResolvedValue([KEY_META])
    mocks.rotatePluginKey.mockResolvedValue({
      created: true,
      key: 'hb_live_rotated_9999',
      meta: { ...KEY_META, prefix: 'hb_live_ro' },
    })
    render(<AgentAccessSection />)

    fireEvent.click(await screen.findByTestId('aa-rotate'))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '重新生成' }))

    await waitFor(() => expect(mocks.rotatePluginKey).toHaveBeenCalledTimes(1))
    expect(await screen.findByTestId('aa-key-value')).toHaveTextContent('hb_live_rotated_9999')
    expect(screen.getByText(/旧 key 立即失效/)).toBeInTheDocument()
    expect(screen.getByTestId('aa-cli').textContent).toContain('hb_live_rotated_9999')
  })

  it('吊销走二次确认，确认后回到「生成我的 key」并清空内存明文', async () => {
    mocks.listPluginKeys.mockResolvedValue([KEY_META])
    mocks.revokePluginKey.mockResolvedValue(undefined)
    render(<AgentAccessSection />)

    fireEvent.click(await screen.findByTestId('aa-revoke'))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/这一步不能撤销/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '吊销' }))

    await waitFor(() => expect(mocks.revokePluginKey).toHaveBeenCalledWith('k1'))
    expect(await screen.findByTestId('aa-generate')).toBeInTheDocument()
    expect(readPluginKeyPlaintext()).toBeNull()
    expect(screen.queryByTestId('aa-key-value')).toBeNull()
  })

  it('接口还没上线（404）时给运营口径，不暴露接口路径', async () => {
    mocks.listPluginKeys.mockRejectedValue({ status: 404, code: 'not_found', message: 'Not Found' })
    render(<AgentAccessSection />)

    expect(await screen.findByText('接入功能需要更新服务端')).toBeInTheDocument()
    expect(screen.getByText(/把客户端与服务端升级到同一版本/)).toBeInTheDocument()
    expect(screen.queryByTestId('aa-generate')).toBeNull()
    // 降级文案里不出现接口路径 / HTTP 细节
    expect(screen.queryByText(/api\/me\/api-key/)).toBeNull()
    expect(screen.queryByText(/404/)).toBeNull()
  })

  it('网络失败时同样不崩，给可重试的提示', async () => {
    mocks.listPluginKeys.mockRejectedValue({})
    render(<AgentAccessSection />)

    expect(await screen.findByText('暂时连不上服务端')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()

    mocks.listPluginKeys.mockResolvedValue([])
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByTestId('aa-generate')).toBeInTheDocument()
  })
})
