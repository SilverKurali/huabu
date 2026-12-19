import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchAssetBlob, validateAssets } from '@/api/client'
import { canvasBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'

import {
  StoryboardReference,
  type ReferenceSelection,
} from './StoryboardReference'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  validateAssets: vi.fn(),
  fetchAssetBlob: vi.fn(),
}))

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: vi.fn(() => ({ server: 'http://test:8000', userId: 'user-a' })),
}))

/**
 * LibraryPicker 是 portal + 真实上传流程；这里的替身只暴露 props，
 * 让测试能精确模拟"旧实例迟到的 onPick / onClose"和"上传后 onPick 再 onClose"的顺序。
 */
const picker = vi.hoisted(() => ({ props: [] as { onPick: (id: string, label: string) => void; onClose: () => void }[] }))
vi.mock('@/components/LibraryPicker', () => ({
  LibraryPicker: (props: { onPick: (id: string, label: string) => void; onClose: () => void }) => {
    picker.props.push(props)
    return (
      <div data-testid="mock-picker">
        <button type="button" data-testid="mock-picker-close" onClick={() => props.onClose()}>
          关闭选择器
        </button>
      </div>
    )
  },
}))

const REF_A = '3f7c5a10-2b4d-4f8e-9a1c-5d6e7f8a9b0c'
const REF_B = '9a1c5d6e-7f8a-4b0c-8d2e-3f4a5b6c7d8e'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

interface Spy {
  selection?: ReferenceSelection | null
  pickerOpen?: boolean
}

let binding: CanvasBinding | null = null

function mount(spy: Spy = {}, frozen = false) {
  return render(
    <StoryboardReference
      frozen={frozen}
      binding={binding}
      onChange={(next) => { spy.selection = next }}
      onPickerOpenChange={(open) => { spy.pickerOpen = open }}
    />,
  )
}

const openButton = () => screen.getByTestId('storyboard-reference-open')
const lastPicker = () => picker.props[picker.props.length - 1]

beforeEach(() => {
  picker.props.length = 0
  localStorage.removeItem('huabu_token')
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], canvasId: 'canvas-r4', dirty: false,
    models: [], modelsLoaded: false, canUndo: false, canRedo: false,
  })
  binding = canvasBinding()
  vi.mocked(validateAssets).mockReset()
  vi.mocked(fetchAssetBlob).mockReset().mockResolvedValue('blob:ref-image')
  URL.createObjectURL = vi.fn(() => 'blob:local')
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/** 选一张图并把组件里随之而来的异步更新（校验 → 预览 blob）都跑完，避免 act 警告 */
async function pick(id: string, label: string) {
  fireEvent.click(openButton())
  await waitFor(() => expect(screen.getByTestId('mock-picker')).toBeInTheDocument())
  await act(async () => {
    lastPicker().onPick(id, label)
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
  })
}

describe('角色参考图组件：权威校验与预览', () => {
  it('选中素材库图片：validateAssets 确认归属与类型后才算可用，并显示名称与缩略图', async () => {
    const spy: Spy = {}
    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'image' }])
    mount(spy)

    expect(screen.getByTestId('storyboard-reference-status')).toHaveTextContent('还没有选择')
    await pick(REF_A, '角色小满')

    await waitFor(() => expect(spy.selection).toEqual({ id: REF_A, label: '角色小满', status: 'ok' }))
    expect(validateAssets).toHaveBeenCalledWith([REF_A])
    expect(fetchAssetBlob).toHaveBeenCalledWith(REF_A)
    expect(screen.getByTestId('storyboard-reference-name')).toHaveTextContent('角色小满')
    await waitFor(() => expect(screen.getByTestId('storyboard-reference-preview')).toHaveAttribute('src', 'blob:ref-image'))
    expect(screen.getByTestId('storyboard-reference-status')).toHaveTextContent('已选择')
  })

  it('预览加载失败只显示"预览不可用"，不伪造图片', async () => {
    const spy: Spy = {}
    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'image' }])
    vi.mocked(fetchAssetBlob).mockRejectedValue(new Error('boom'))
    mount(spy)
    await pick(REF_A, '角色小满')

    await waitFor(() => expect(spy.selection?.status).toBe('ok'))
    await waitFor(() => expect(screen.getByTestId('storyboard-reference-preview-failed')).toBeInTheDocument())
    expect(screen.queryByTestId('storyboard-reference-preview')).toBeNull()
  })

  it('素材不存在 / 类型不是图片 / 网络错误分别有明确原因，且都不算可用', async () => {
    const spy: Spy = {}
    mount(spy)

    vi.mocked(validateAssets).mockResolvedValue([])
    await pick(REF_A, '已删除的图')
    await waitFor(() => expect(spy.selection?.status).toBe('missing'))
    expect(screen.getByTestId('storyboard-reference-error')).toHaveTextContent('已不存在')

    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'audio' }])
    fireEvent.click(openButton())
    act(() => lastPicker().onPick(REF_A, '音频'))
    await waitFor(() => expect(spy.selection?.status).toBe('wrong-kind'))
    expect(screen.getByTestId('storyboard-reference-error')).toHaveTextContent('只能选图片素材')

    vi.mocked(validateAssets).mockRejectedValue(new Error('network'))
    fireEvent.click(openButton())
    act(() => lastPicker().onPick(REF_B, '网络失败'))
    await waitFor(() => expect(spy.selection?.status).toBe('error'))
    expect(screen.getByTestId('storyboard-reference-error')).toHaveTextContent('无法确认素材归属')
    expect(fetchAssetBlob).not.toHaveBeenCalled()
  })
})

describe('角色参考图组件：异步竞态与 blob 释放', () => {
  it('A/B 两次校验乱序返回时只认最新一次选择', async () => {
    const spy: Spy = {}
    const first = deferred<{ id: string; kind: string }[]>()
    const second = deferred<{ id: string; kind: string }[]>()
    vi.mocked(validateAssets)
      .mockReturnValueOnce(first.promise as never)
      .mockReturnValueOnce(second.promise as never)
    mount(spy)

    await pick(REF_A, '角色 A')
    fireEvent.click(openButton())
    act(() => lastPicker().onPick(REF_B, '角色 B'))

    // B 先回，A 后回：A 的迟到结论不能覆盖 B
    await act(async () => { second.resolve([{ id: REF_B, kind: 'image' }]) })
    await act(async () => { first.resolve([{ id: REF_A, kind: 'image' }]) })

    expect(spy.selection).toEqual({ id: REF_B, label: '角色 B', status: 'ok' })
    expect(fetchAssetBlob).toHaveBeenCalledTimes(1)
    expect(fetchAssetBlob).toHaveBeenCalledWith(REF_B)
  })

  it('移除后迟到的校验结果不会把图挂回来；移除会释放预览 blob', async () => {
    const spy: Spy = {}
    const pending = deferred<{ id: string; kind: string }[]>()
    vi.mocked(validateAssets).mockResolvedValueOnce([{ id: REF_A, kind: 'image' }]).mockReturnValueOnce(pending.promise as never)
    mount(spy)

    await pick(REF_A, '角色 A')
    await waitFor(() => expect(spy.selection?.status).toBe('ok'))
    const url = await screen.findByTestId('storyboard-reference-preview').then((img) => img.getAttribute('src'))

    // 再选一张（校验挂起中）然后移除
    fireEvent.click(openButton())
    act(() => lastPicker().onPick(REF_B, '角色 B'))
    fireEvent.click(screen.getByTestId('storyboard-reference-remove'))
    expect(spy.selection).toBeNull()

    await act(async () => { pending.resolve([{ id: REF_B, kind: 'image' }]) })
    expect(spy.selection).toBeNull()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url)
  })

  it('换图时释放上一张预览 URL', async () => {
    const spy: Spy = {}
    vi.mocked(fetchAssetBlob)
      .mockResolvedValueOnce('blob:first')
      .mockResolvedValueOnce('blob:second')
    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'image' }])
    mount(spy)

    await pick(REF_A, '角色 A')
    await waitFor(() => expect(screen.getByTestId('storyboard-reference-preview')).toHaveAttribute('src', 'blob:first'))

    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_B, kind: 'image' }])
    fireEvent.click(openButton())
    act(() => lastPicker().onPick(REF_B, '角色 B'))
    await waitFor(() => expect(screen.getByTestId('storyboard-reference-preview')).toHaveAttribute('src', 'blob:second'))
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:first')
  })

  it('卸载时作废在飞校验并释放预览 blob', async () => {
    const spy: Spy = {}
    const pending = deferred<{ id: string; kind: string }[]>()
    vi.mocked(validateAssets).mockResolvedValueOnce([{ id: REF_A, kind: 'image' }]).mockReturnValueOnce(pending.promise as never)
    const view = mount(spy)

    await pick(REF_A, '角色 A')
    await waitFor(() => expect(spy.selection?.status).toBe('ok'))
    const url = await screen.findByTestId('storyboard-reference-preview').then((img) => img.getAttribute('src'))

    fireEvent.click(openButton())
    act(() => lastPicker().onPick(REF_B, '角色 B'))
    const before = spy.selection
    view.unmount()
    await act(async () => { pending.resolve([{ id: REF_B, kind: 'image' }]) })

    expect(spy.selection).toBe(before)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url)
  })

  it('预览 blob 迟到前绑定已失效（A→B→A）：过期 blob 必须释放，绝不回填预览', async () => {
    const spy: Spy = {}
    const blob = deferred<string>()
    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'image' }])
    vi.mocked(fetchAssetBlob).mockReturnValueOnce(blob.promise as never)
    mount(spy)

    await pick(REF_A, '角色 A')
    await waitFor(() => expect(spy.selection?.status).toBe('ok'))

    // 校验早通过、blob 还在路上：这期间切走画布再切回来
    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-B', name: 'B', version: 1, viewport: {}, nodes: [], edges: [], groups: [],
      } as never)
    })
    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-r4', name: 'A', version: 1, viewport: {}, nodes: [], edges: [], groups: [],
      } as never)
    })

    await act(async () => { blob.resolve('blob:stale') })

    // 过期 blob 只许被释放，不许被画出来
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:stale')
    expect(screen.queryByTestId('storyboard-reference-preview')).toBeNull()
    // 参考状态明确作废：不能退回"没选图"让父窗口照旧插入
    expect(spy.selection).not.toBeNull()
    expect(spy.selection?.status).toBe('error')
    expect(screen.getByTestId('storyboard-reference-error')).toHaveTextContent('画布或账号已变化')
  })

  it('同 sub 换 token（不触发 beginSession）：校验迟到结果零回填，参考状态明确作废', async () => {
    const spy: Spy = {}
    const pending = deferred<{ id: string; kind: string }[]>()
    localStorage.setItem('huabu_token', 'token-a')
    vi.mocked(validateAssets).mockReturnValueOnce(pending.promise as never)
    mount(spy)

    await pick(REF_A, '角色 A')
    // 同一 subject，但在别的标签页把 token 换掉了：epochs 全都不变
    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => { pending.resolve([{ id: REF_A, kind: 'image' }]) })

    expect(spy.selection?.status).toBe('error')
    expect(screen.getByTestId('storyboard-reference-error')).toHaveTextContent('画布或账号已变化')
    expect(fetchAssetBlob).not.toHaveBeenCalled()
    localStorage.removeItem('huabu_token')
  })

  it('同 sub 换 token 期间预览 blob 迟到：释放且不回填，参考状态明确作废', async () => {
    const spy: Spy = {}
    const blob = deferred<string>()
    localStorage.setItem('huabu_token', 'token-a')
    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'image' }])
    vi.mocked(fetchAssetBlob).mockReturnValueOnce(blob.promise as never)
    mount(spy)

    await pick(REF_A, '角色 A')
    await waitFor(() => expect(spy.selection?.status).toBe('ok'))

    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => { blob.resolve('blob:stale-token') })

    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:stale-token')
    expect(screen.queryByTestId('storyboard-reference-preview')).toBeNull()
    expect(spy.selection?.status).toBe('error')
    expect(screen.getByTestId('storyboard-reference-error')).toHaveTextContent('画布或账号已变化')
    localStorage.removeItem('huabu_token')
  })

  it('校验期间切画布再切回来（A→B→A）：结论不落地，明确提示重新选择', async () => {
    const spy: Spy = {}
    const pending = deferred<{ id: string; kind: string }[]>()
    vi.mocked(validateAssets).mockReturnValueOnce(pending.promise as never)
    mount(spy)

    await pick(REF_A, '角色 A')
    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-B', name: 'B', version: 1, viewport: {}, nodes: [], edges: [], groups: [],
      } as never)
    })
    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-r4', name: 'A', version: 1, viewport: {}, nodes: [], edges: [], groups: [],
      } as never)
    })
    await act(async () => { pending.resolve([{ id: REF_A, kind: 'image' }]) })

    // 明确作废（不是清空）：清空会被父窗口当成"没选图"而放行无图插入
    expect(spy.selection).toEqual({ id: REF_A, label: '角色 A', status: 'error' })
    expect(screen.getByTestId('storyboard-reference-error')).toHaveTextContent('画布或账号已变化')
    expect(fetchAssetBlob).not.toHaveBeenCalled()
  })
})

describe('角色参考图组件：选择器实例隔离', () => {
  it('旧实例迟到的 onPick / onClose 不会串到新实例；正常 onPick 后的自动 onClose 不误杀结论', async () => {
    const spy: Spy = {}
    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'image' }])
    mount(spy)

    fireEvent.click(openButton())
    await waitFor(() => expect(spy.pickerOpen).toBe(true))
    const first = lastPicker()

    // 关掉第一个实例，再开一个新的
    fireEvent.click(screen.getByTestId('mock-picker-close'))
    await waitFor(() => expect(spy.pickerOpen).toBe(false))
    fireEvent.click(openButton())
    await waitFor(() => expect(screen.getByTestId('mock-picker')).toBeInTheDocument())
    const second = lastPicker()
    expect(second).not.toBe(first)

    // 旧实例晚到的上传结果：不能认领，也不能关掉新选择器
    act(() => first.onPick(REF_B, '旧上传'))
    expect(validateAssets).not.toHaveBeenCalled()
    expect(screen.getByTestId('mock-picker')).toBeInTheDocument()
    expect(spy.pickerOpen).toBe(true)

    // 旧实例迟到的 onClose 同样不能关掉新选择器
    act(() => first.onClose())
    expect(screen.getByTestId('mock-picker')).toBeInTheDocument()

    // 新实例正常选择：onPick 消费实例后，随后的 onClose 不能把结论作废
    act(() => second.onPick(REF_A, '角色小满'))
    act(() => second.onClose())
    await waitFor(() => expect(spy.selection).toEqual({ id: REF_A, label: '角色小满', status: 'ok' }))
    expect(spy.pickerOpen).toBe(false)
  })

  it('选择器打开期间 token 被替换：已选的 A 预览被清掉，迟到的 A 也不回填', async () => {
    const spy: Spy = {}
    localStorage.setItem('huabu_token', 'token-a')
    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'image' }])
    mount(spy)

    // A 已经正常选上：预览 blob 也加载完了
    await pick(REF_A, '角色 A')
    await waitFor(() => expect(spy.selection?.status).toBe('ok'))
    await waitFor(() => expect(screen.getByTestId('storyboard-reference-preview')).toHaveAttribute('src', 'blob:ref-image'))

    // 打开「更换」后 token 被替换，接着挑 B：B 属于别的会话，不能认领
    fireEvent.click(openButton())
    await waitFor(() => expect(screen.getByTestId('mock-picker')).toBeInTheDocument())
    const instance = lastPicker()
    localStorage.setItem('huabu_token', 'token-b')
    act(() => instance.onPick(REF_B, '角色 B'))

    expect(validateAssets).toHaveBeenCalledTimes(1)
    expect(spy.selection).toEqual({ id: REF_B, label: '角色 B', status: 'error' })
    expect(screen.getByTestId('storyboard-reference-name')).toHaveTextContent('角色 B')
    // A 的预览必须被释放：不能出现"名字是 B、图还是 A"
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ref-image')
    expect(screen.queryByTestId('storyboard-reference-preview')).toBeNull()

    // 迟到的 A：校验发出后 token 再变，旧结论与旧预览都不得回填
    const pending = deferred<{ id: string; kind: string }[]>()
    vi.mocked(validateAssets).mockReturnValueOnce(pending.promise as never)
    fireEvent.click(openButton())
    await waitFor(() => expect(screen.getByTestId('mock-picker')).toBeInTheDocument())
    act(() => lastPicker().onPick(REF_A, '角色 A'))
    expect(spy.selection?.status).toBe('checking')
    localStorage.setItem('huabu_token', 'token-c')
    await act(async () => { pending.resolve([{ id: REF_A, kind: 'image' }]) })

    expect(spy.selection?.status).toBe('error')
    expect(screen.queryByTestId('storyboard-reference-preview')).toBeNull()
    expect(fetchAssetBlob).toHaveBeenCalledTimes(1)
    localStorage.removeItem('huabu_token')
  })

  it('frozen 时不能打开选择器、不能换图或移除', async () => {
    const spy: Spy = {}
    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'image' }])
    const view = mount(spy)
    await pick(REF_A, '角色 A')
    await waitFor(() => expect(spy.selection?.status).toBe('ok'))

    view.rerender(
      <StoryboardReference
        frozen
        binding={binding}
        onChange={(next) => { spy.selection = next }}
        onPickerOpenChange={(open) => { spy.pickerOpen = open }}
      />,
    )
    expect(openButton()).toBeDisabled()
    expect(screen.getByTestId('storyboard-reference-remove')).toBeDisabled()
    fireEvent.click(openButton())
    expect(screen.queryByTestId('mock-picker')).toBeNull()
    expect(spy.pickerOpen).toBe(false)
  })
})
