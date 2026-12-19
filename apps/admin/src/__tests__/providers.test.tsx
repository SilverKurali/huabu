import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Providers from '../pages/Providers'
import type { ProviderKeyRow, ProviderRow } from '../api'

const api = vi.hoisted(() => ({
  getProviders: vi.fn(),
  getPlatformTemplates: vi.fn(),
  getProviderKeys: vi.fn(),
  addProviderKey: vi.fn(),
  patchProviderKey: vi.fn(),
  deleteProviderKey: vi.fn(),
  patchProvider: vi.fn(),
  createProvider: vi.fn(),
  deleteProvider: vi.fn(),
  probeProvider: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

const provider = (id: string, name: string): ProviderRow => ({
  id,
  name,
  adapter: 'chat_completions',
  base_url: `https://${id}.example.com/v1`,
  api_key_masked: 'sk-****abcd',
  has_key: true,
  enabled: true,
  rpm_limit: 10,
  notes: null,
})

const key = (id: string, name: string): ProviderKeyRow => ({
  id,
  name,
  api_key_masked: `sk-****${id}`,
  enabled: true,
  fail_count: 0,
  in_cooldown: false,
  last_used_at: null,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getProviders.mockReset().mockResolvedValue([provider('a', '供应商A'), provider('b', '供应商B')])
  api.getPlatformTemplates.mockReset().mockResolvedValue([
    { id: 't1', name: '模板平台', adapter: 'responses', base_url: 'https://tpl.example.com/v1', docs: 'https://docs', notes: '内置模板' },
  ])
  api.getProviderKeys.mockReset().mockResolvedValue([])
  api.addProviderKey.mockReset().mockResolvedValue({ id: 'k-new' })
  api.patchProviderKey.mockReset().mockResolvedValue({ id: 'k1' })
  api.deleteProviderKey.mockReset().mockResolvedValue(undefined)
  api.patchProvider.mockReset().mockResolvedValue({ id: 'a' })
  api.createProvider.mockReset().mockResolvedValue({ id: 'new' })
  api.deleteProvider.mockReset().mockResolvedValue(undefined)
  api.probeProvider.mockReset().mockResolvedValue({ ok: true, message: 'ok', models: [] })
})

describe('主列表', () => {
  it('加载失败给出可重试错误态，不伪装成空列表', async () => {
    api.getProviders.mockRejectedValueOnce(new Error('接口未就绪'))
    render(<Providers />)

    expect(await screen.findByText('接口未就绪')).toBeInTheDocument()
    expect(screen.queryByText('还没有配置任何供应商')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /^重\s*试$/ }))
    expect(await screen.findByText('供应商A')).toBeInTheDocument()
  })

  it('停用启用中的供应商需要二次确认，启用已停用供应商直接生效', async () => {
    api.getProviders.mockResolvedValue([
      provider('a', '供应商A'),
      { ...provider('b', '供应商B'), enabled: false },
    ])
    render(<Providers />)
    await screen.findByText('供应商A')

    // 点击已启用供应商的开关：弹 Popconfirm，确认前零写请求
    fireEvent.click(screen.getByRole('switch', { name: '启用 供应商A' }))
    expect(await screen.findByText('停用「供应商A」？')).toBeInTheDocument()
    expect(api.patchProvider).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '确认停用' }))
    await waitFor(() => expect(api.patchProvider).toHaveBeenCalledWith('a', { enabled: false }))

    // 点击已停用供应商的开关：直接启用
    fireEvent.click(screen.getByRole('switch', { name: '启用 供应商B' }))
    await waitFor(() => expect(api.patchProvider).toHaveBeenCalledWith('b', { enabled: true }))
  })
})

describe('供应商表单', () => {
  it('编辑时 Key 留空、点取消不发任何写请求', { timeout: 60000 }, async () => {
    render(<Providers />)
    await screen.findByText('供应商A')

    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0])
    const keyInput = await screen.findByLabelText('API Key（留空表示不修改）')
    expect((keyInput as HTMLInputElement).value).toBe('')

    fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/ }))
    expect(api.patchProvider).not.toHaveBeenCalled()
    expect(api.createProvider).not.toHaveBeenCalled()
  })

  it('平台模板会填充名称 / 协议 / Base URL', async () => {
    render(<Providers />)
    await screen.findByText('供应商A')
    fireEvent.click(screen.getByRole('button', { name: /^添加供应商$/ }))

    // 先手动填一个 Key：模板只该填名称/协议/URL/备注，不能覆盖用户已经输入的凭据
    fireEvent.change(await screen.findByLabelText('API Key'), { target: { value: 'sk-keep' } })

    // 模板下拉没有 name，antd 不会给 label 关联控件：按顺序取第一个 combobox
    const combos = screen.getAllByRole('combobox')
    fireEvent.mouseDown(combos[0])
    fireEvent.click(await screen.findByText('模板平台（responses）'))

    await waitFor(() =>
      expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('模板平台'),
    )
    expect((screen.getByLabelText('Base URL') as HTMLInputElement).value).toBe('https://tpl.example.com/v1')
    // 协议被模板填成 responses（按选中项 title 定位，避免与下拉选项重名）
    expect(
      document.querySelector('.ant-select-selection-item[title="Responses（/responses）"]'),
    ).not.toBeNull()
    // 已输入的 Key 保持不动
    expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('sk-keep')
  })

  it('保存请求在飞时连点只发一次', { timeout: 60000 }, async () => {
    const pending = deferred<{ id: string }>()
    api.createProvider.mockReturnValue(pending.promise)
    render(<Providers />)
    await screen.findByText('供应商A')
    fireEvent.click(screen.getByRole('button', { name: /^添加供应商$/ }))

    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: '新供应商' } })
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://new.example.com/v1' } })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-new' } })

    const save = screen.getByRole('button', { name: /^保\s*存$/ })
    fireEvent.click(save)
    await waitFor(() => expect(api.createProvider).toHaveBeenCalledTimes(1))
    fireEvent.click(save)
    expect(api.createProvider).toHaveBeenCalledTimes(1)

    await act(async () => { pending.resolve({ id: 'new' }) })
  })

  it('保存中关掉再打开另一家：旧结果不会关掉新表单', { timeout: 60000 }, async () => {
    const pending = deferred<{ id: string }>()
    api.createProvider.mockReturnValue(pending.promise)
    render(<Providers />)
    await screen.findByText('供应商A')

    // A：新表单，填名保存（在飞）
    fireEvent.click(screen.getByRole('button', { name: /^添加供应商$/ }))
    fireEvent.change(await screen.findByLabelText('名称'), { target: { value: 'A 表单' } })
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://a.example.com/v1' } })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-a' } })
    fireEvent.click(screen.getByRole('button', { name: /^保\s*存$/ }))
    await waitFor(() => expect(api.createProvider).toHaveBeenCalledTimes(1))

    // 关掉，打开 B 的编辑
    fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/ }))
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1])
    expect((await screen.findByLabelText('名称') as HTMLInputElement).value).toBe('供应商B')

    // A 的保存迟到返回：不能关掉 B、也不能把 B 的输入改掉
    await act(async () => { pending.resolve({ id: 'new' }) })
    await waitFor(() => expect(screen.getByLabelText('名称')).toBeInTheDocument())
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('供应商B')
    expect(screen.getByText('编辑供应商 · 供应商B')).toBeInTheDocument()
  })
})

describe('Key 池', () => {
  it('读取中 / 失败 / 空态分开表达', { timeout: 60000 }, async () => {
    const pending = deferred<ProviderKeyRow[]>()
    api.getProviderKeys.mockReturnValueOnce(pending.promise)
    render(<Providers />)
    await screen.findByText('供应商A')

    fireEvent.click(screen.getAllByRole('button', { name: 'Key（多账号）' })[0])
    expect(await screen.findByRole('status')).toHaveTextContent('正在读取 Key 池…')
    expect(screen.queryByText('这个供应商还没有配置 Key')).toBeNull()

    await act(async () => { pending.reject(new Error('Key 接口失败')) })
    expect(await screen.findByText('Key 接口失败')).toBeInTheDocument()
    expect(screen.queryByText('这个供应商还没有配置 Key')).toBeNull()

    // 重试后是真空态
    api.getProviderKeys.mockResolvedValueOnce([])
    fireEvent.click(screen.getByRole('button', { name: /^重\s*试$/ }))
    expect(await screen.findByText('这个供应商还没有配置 Key')).toBeInTheDocument()
  })

  it('A 池的 GET 晚到不会覆盖 B 池', { timeout: 60000 }, async () => {
    const slowA = deferred<ProviderKeyRow[]>()
    api.getProviderKeys.mockImplementation((id: string) =>
      id === 'a' ? slowA.promise : Promise.resolve([key('kb', 'B 的 Key')]),
    )
    render(<Providers />)
    await screen.findByText('供应商A')

    fireEvent.click(screen.getAllByRole('button', { name: 'Key（多账号）' })[0])
    fireEvent.click(screen.getByRole('button', { name: /^关\s*闭$/ }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Key（多账号）' })[1])

    expect(await screen.findByText('B 的 Key')).toBeInTheDocument()
    await act(async () => { slowA.resolve([key('ka', 'A 的 Key')]) })
    expect(screen.queryByText('A 的 Key')).toBeNull()
    expect(screen.getByText('B 的 Key')).toBeInTheDocument()
  })

  it('A 添加未完成时关 A 开 B：A 的结果不清掉 B 的新输入', { timeout: 60000 }, async () => {
    const addA = deferred<{ id: string }>()
    api.addProviderKey.mockReturnValueOnce(addA.promise)
    api.getProviderKeys.mockImplementation((id: string) =>
      Promise.resolve(id === 'b' ? [key('kb', 'B 的 Key')] : []),
    )
    render(<Providers />)
    await screen.findByText('供应商A')

    fireEvent.click(screen.getAllByRole('button', { name: 'Key（多账号）' })[0])
    await screen.findByText('这个供应商还没有配置 Key')
    fireEvent.change(screen.getByLabelText('新 Key 值'), { target: { value: 'sk-a-new' } })
    fireEvent.click(screen.getByRole('button', { name: /^添\s*加$/ }))
    await waitFor(() => expect(api.addProviderKey).toHaveBeenCalledWith('a', {
      name: '新 Key',
      api_key: 'sk-a-new',
    }))

    // 关 A、开 B，并在 B 里输入新 Key
    fireEvent.click(screen.getByRole('button', { name: /^关\s*闭$/ }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Key（多账号）' })[1])
    await screen.findByText('B 的 Key')
    fireEvent.change(screen.getByLabelText('新 Key 值'), { target: { value: 'sk-b-input' } })

    // A 的添加迟到返回
    await act(async () => { addA.resolve({ id: 'k-a' }) })

    // B 的输入与列表都不受影响，添加按钮也不会被旧池的 pending 卡住
    expect((screen.getByLabelText('新 Key 值') as HTMLInputElement).value).toBe('sk-b-input')
    expect(screen.getByText('B 的 Key')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^添\s*加$/ })).toBeEnabled()
  })

  it('同一个池里，旧的初始 GET 晚到也不会覆盖添加后的新结果', { timeout: 60000 }, async () => {
    const slowInitial = deferred<ProviderKeyRow[]>()
    let call = 0
    api.getProviderKeys.mockImplementation(() => {
      call += 1
      // 第一次是打开池的初始读取（很慢）；第二次是添加成功后的重载（很快）
      return call === 1 ? slowInitial.promise : Promise.resolve([key('k-new', '刚添加的 Key')])
    })
    render(<Providers />)
    await screen.findByText('供应商A')

    fireEvent.click(screen.getAllByRole('button', { name: 'Key（多账号）' })[0])
    await screen.findByRole('status')

    fireEvent.change(screen.getByLabelText('新 Key 值'), { target: { value: 'sk-new' } })
    fireEvent.click(screen.getByRole('button', { name: /^添\s*加$/ }))
    expect(await screen.findByText('刚添加的 Key')).toBeInTheDocument()

    // 初始的旧 GET 现在才回来（旧列表：空）
    await act(async () => { slowInitial.resolve([]) })

    // 仍然显示添加后的结果，没有被旧 GET 清空
    expect(screen.getByText('刚添加的 Key')).toBeInTheDocument()
    expect(screen.queryByText('这个供应商还没有配置 Key')).toBeNull()
  })

  it('添加 Key 请求在飞时连点只发一次', { timeout: 60000 }, async () => {
    const pending = deferred<{ id: string }>()
    api.addProviderKey.mockReturnValue(pending.promise)
    render(<Providers />)
    await screen.findByText('供应商A')

    fireEvent.click(screen.getAllByRole('button', { name: 'Key（多账号）' })[0])
    await screen.findByText('这个供应商还没有配置 Key')
    fireEvent.change(screen.getByLabelText('新 Key 值'), { target: { value: 'sk-dup' } })

    const add = screen.getByRole('button', { name: /^添\s*加$/ })
    fireEvent.click(add)
    await waitFor(() => expect(api.addProviderKey).toHaveBeenCalledTimes(1))
    // 第二次点击被同步锁挡住
    fireEvent.click(add)
    expect(api.addProviderKey).toHaveBeenCalledTimes(1)

    await act(async () => { pending.resolve({ id: 'k1' }) })
  })

  it('关闭后未提交的新 Key 输入被清空', { timeout: 60000 }, async () => {
    render(<Providers />)
    await screen.findByText('供应商A')

    fireEvent.click(screen.getAllByRole('button', { name: 'Key（多账号）' })[0])
    await screen.findByText('这个供应商还没有配置 Key')
    fireEvent.change(screen.getByLabelText('新 Key 备注名'), { target: { value: '账号X' } })
    fireEvent.change(screen.getByLabelText('新 Key 值'), { target: { value: 'sk-x' } })

    fireEvent.click(screen.getByRole('button', { name: /^关\s*闭$/ }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Key（多账号）' })[0])
    await screen.findByText('这个供应商还没有配置 Key')

    expect((screen.getByLabelText('新 Key 备注名') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('新 Key 值') as HTMLInputElement).value).toBe('')
  })
})
