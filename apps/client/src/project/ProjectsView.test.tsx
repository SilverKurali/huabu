import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCanvasStore } from '@/store/canvas'

import ProjectsView from './ProjectsView'
import { useProjectStore } from './store'

/**
 * 只验证行为，不验证颜色/间距：
 * 打开调对 id、取消删除既不删也不打开、错误不混进空态、任务入口用同一回调。
 */
const api = vi.hoisted(() => ({
  listProjects: vi.fn(),
  createProject: vi.fn(),
  deleteProject: vi.fn(),
  setProjectFolder: vi.fn(),
  listCanvases: vi.fn(),
  getProjectCanvas: vi.fn(),
  openProjectShare: vi.fn(),
  closeProjectShare: vi.fn(),
}))

/**
 * 总览窗口换成桩：这个文件测的是"项目卡片上的入口"，不是总览本身
 * （那一份由 ProjectOverview.test.tsx 覆盖）。用文件级 mock 而不是 doMock ——
 * ProjectsView 在模块加载时就已经 import 了它，测试内才 mock 改不到。
 */
vi.mock('@/project/ProjectOverview', () => ({
  default: ({ projectId, onClose }: { projectId: string; onClose: () => void }) => (
    <div data-testid="po-stub" data-project={projectId}>
      <button data-testid="po-stub-close" onClick={onClose}>关闭</button>
    </div>
  ),
}))

const asset = vi.hoisted(() => ({ useAsset: vi.fn() }))

vi.mock('@/api/useAsset', () => asset)

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  ...api,
}))

const project = (id: string, name: string, coverAssetId?: string) => ({
  id, name, folder: '', coverAssetId,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

/**
 * 挂载后先把挂载时那次 loadProjects 的异步结果冲掉：
 * 否则断言结束时它才回来，测试会报 act() 警告，也不代表真实时序。
 */
async function mountView(props: { onOpenTasks?: () => void; onLogout?: () => void } = {}) {
  const view = render(
    <ProjectsView onLogout={props.onLogout ?? (() => {})} onOpenTasks={props.onOpenTasks} />,
  )
  await act(async () => {})
  return view
}

function seed(patch: Partial<ReturnType<typeof useProjectStore.getState>> = {}) {
  useProjectStore.setState({
    view: 'projects',
    projects: [project('p1', '项目')],
    projectId: null,
    canvases: [],
    canvasId: null,
    loading: false,
    error: '',
    ...patch,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(window, 'confirm').mockReturnValue(false)
  vi.spyOn(window, 'prompt').mockReturnValue(null)
  asset.useAsset.mockImplementation((assetId?: string) => assetId
    ? { type: 'image' as const, url: `blob:${assetId}` }
    : undefined)
  api.listProjects.mockResolvedValue([project('p1', '项目')])
  api.deleteProject.mockResolvedValue(undefined)
  api.setProjectFolder.mockImplementation(async (id: string, folder: string) => ({ ...project(id, '项目'), folder }))
  useCanvasStore.setState({ canvasId: null, dirty: false })
  seed()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('项目入口', () => {
  it('点“打开画布”用该项目 id 打开', async () => {
    const openProject = vi.spyOn(useProjectStore.getState(), 'openProject').mockResolvedValue()
    await mountView()

    fireEvent.click(screen.getByRole('button', { name: '打开画布' }))
    await waitFor(() => expect(openProject).toHaveBeenCalledWith('p1'))
  })

  it('长名称完整可访问：卡面文字与 title 都是全名，不截断成假名字', async () => {
    const long = '某客户的 AI 短剧与漫剧联合创作项目（第一季）——含分镜、配音与封面主视觉'
    seed({ projects: [project('p2', long)] })
    api.listProjects.mockResolvedValue([project('p2', long)])
    await mountView()

    const name = await screen.findByTitle(long)
    expect(name).toHaveTextContent(long)
  })
})

describe('项目封面', () => {
  it('把服务端 cover_asset_id 映射为 coverAssetId，并兼容没有该字段的旧响应', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify([
      { id: 'p1', name: '有封面', folder: '真实文件夹', cover_asset_id: 'cover-1' },
      { id: 'p2', name: '无封面', folder: '', cover_asset_id: null },
      { id: 'p3', name: '旧响应', folder: '' },
    ]), { status: 200 })))

    const { listProjects: requestProjects } = await vi.importActual<typeof import('@/api/client')>('@/api/client')
    await expect(requestProjects()).resolves.toEqual([
      { id: 'p1', name: '有封面', folder: '真实文件夹', coverAssetId: 'cover-1' },
      { id: 'p2', name: '无封面', folder: '', coverAssetId: null },
      { id: 'p3', name: '旧响应', folder: '' },
    ])
  })

  it('用 useAsset 显示真实封面，保留标题、类型、真实 folder 和卡片交互', async () => {
    const openProject = vi.spyOn(useProjectStore.getState(), 'openProject').mockResolvedValue()
    const covered = { ...project('p1', '星海', 'cover-1'), folder: '影视/第一季' }
    seed({ projects: [covered] })
    api.listProjects.mockResolvedValue([covered])
    await mountView()

    const cover = await screen.findByRole('img', { name: '项目「星海」的封面' })
    expect(cover).toHaveAttribute('src', 'blob:cover-1')
    expect(asset.useAsset).toHaveBeenCalledWith('cover-1')
    expect(screen.getByTitle('星海')).toHaveTextContent('星海')
    expect(screen.getByText('画布项目')).toBeInTheDocument()
    expect(screen.getByTitle('文件夹：影视/第一季')).toHaveTextContent('影视/第一季')
    expect(document.querySelector('time')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '项目「星海」的更多操作' }))
    expect(screen.getByRole('menu', { name: '项目「星海」的更多操作' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开画布' }))
    await waitFor(() => expect(openProject).toHaveBeenCalledWith('p1'))
  })

  it('没有 coverAssetId 时保留当前首字视觉', async () => {
    await mountView()

    expect(document.querySelector('.pw-card-symbol')).toHaveTextContent('项')
    expect(screen.queryByRole('img', { name: '项目「项目」的封面' })).toBeNull()
  })

  it('素材请求失败时回退首字', async () => {
    asset.useAsset.mockReturnValue({ type: 'text', error: '素材加载失败' })
    seed({ projects: [project('p1', '项目', 'cover-missing')] })
    api.listProjects.mockResolvedValue([project('p1', '项目', 'cover-missing')])
    await mountView()

    expect(asset.useAsset).toHaveBeenCalledWith('cover-missing')
    expect(document.querySelector('.pw-card-symbol')).toHaveTextContent('项')
    expect(screen.queryByRole('img', { name: '项目「项目」的封面' })).toBeNull()
    expect(screen.getByRole('button', { name: '打开画布' })).toBeEnabled()
  })

  it('图片解码失败时移除破损图片并回退首字', async () => {
    seed({ projects: [project('p1', '项目', 'cover-broken')] })
    api.listProjects.mockResolvedValue([project('p1', '项目', 'cover-broken')])
    await mountView()

    const cover = await screen.findByRole('img', { name: '项目「项目」的封面' })
    fireEvent.error(cover)

    await waitFor(() => {
      expect(screen.queryByRole('img', { name: '项目「项目」的封面' })).toBeNull()
    })
    expect(document.querySelector('.pw-card-symbol')).toHaveTextContent('项')
    expect(screen.getByTitle('项目')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '项目「项目」的更多操作' })).toBeEnabled()
  })
})

describe('进行中反馈与并发互斥', () => {
  it('打开时显示“正在打开…”，并锁住新建与其它卡片动作；连点只发一次', async () => {
    let release!: () => void
    const openProject = vi
      .spyOn(useProjectStore.getState(), 'openProject')
      .mockReturnValue(new Promise<void>((resolve) => { release = resolve }))
    await mountView()

    fireEvent.click(screen.getByRole('button', { name: '打开画布' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '正在打开…' })).toBeInTheDocument())

    // 同一个按钮已经禁用：再点不会发第二次
    fireEvent.click(screen.getByRole('button', { name: '正在打开…' }))
    expect(openProject).toHaveBeenCalledTimes(1)
    // 新建与删除在这段时间内都不可点，避免并发打开两张画布
    expect(screen.getByRole('button', { name: '新建项目' })).toBeDisabled()
    // 删除收进「更多」菜单：菜单触发钮随 busy 一起禁用，危险动作同样不可达
    expect(screen.getByRole('button', { name: '项目「项目」的更多操作' })).toBeDisabled()

    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('button', { name: '打开画布' })).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '新建项目' })).toBeEnabled()
  })

  it('新建进行中不会因为连点再开一个项目', async () => {
    let release!: () => void
    const newProject = vi
      .spyOn(useProjectStore.getState(), 'newProject')
      .mockReturnValue(new Promise<void>((resolve) => { release = resolve }))
    await mountView()

    fireEvent.click(screen.getByRole('button', { name: '新建项目' }))
    // aria-label 固定为「新建项目」，可见文案变成进行中；两者都要能反映状态
    const creating = screen.getByRole('button', { name: '新建项目' })
    await waitFor(() => expect(creating).toHaveTextContent('正在创建…'))
    expect(creating).toBeDisabled()
    fireEvent.click(creating)
    expect(newProject).toHaveBeenCalledTimes(1)

    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('button', { name: '新建项目' })).toBeInTheDocument())
  })
})

describe('删除项目', () => {
  it('取消 FormDialog 确认既不删除也不打开项目', async () => {
    const openProject = vi.spyOn(useProjectStore.getState(), 'openProject').mockResolvedValue()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await mountView()

    fireEvent.click(screen.getByRole('button', { name: '项目「项目」的更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '删除项目「项目」' }))
    await screen.findByRole('dialog', { name: '删除项目' })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(confirm).not.toHaveBeenCalled()
    expect(api.deleteProject).not.toHaveBeenCalled()
    expect(openProject).not.toHaveBeenCalled()
    expect(screen.getByTitle('项目')).toBeInTheDocument()
  })

  it('确认后只删除；删完没有项目时停在项目页，不打开任何画布', async () => {
    const openProject = vi.spyOn(useProjectStore.getState(), 'openProject').mockResolvedValue()
    // 挂载时读一次列表，删除后重读为空 —— 这正是"最后一个项目被删掉"的真实路径
    api.listProjects.mockResolvedValueOnce([project('p1', '项目')]).mockResolvedValue([])
    await mountView()

    fireEvent.click(screen.getByRole('button', { name: '项目「项目」的更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '删除项目「项目」' }))
    await screen.findByRole('dialog', { name: '删除项目' })
    fireEvent.click(screen.getByRole('button', { name: '删除项目' }))

    await waitFor(() => expect(api.deleteProject).toHaveBeenCalledWith('p1'))
    await waitFor(() => expect(screen.getByText('还没有项目')).toBeInTheDocument())
    expect(openProject).not.toHaveBeenCalled()
    expect(useProjectStore.getState().view).toBe('projects')
  })

  it('异步删除防重复，失败原文留在弹窗中', async () => {
    const pending = deferred<void>()
    const removeProject = vi.spyOn(useProjectStore.getState(), 'removeProject').mockReturnValue(pending.promise)
    await mountView()
    fireEvent.click(screen.getByRole('button', { name: '项目「项目」的更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '删除项目「项目」' }))
    await screen.findByRole('dialog', { name: '删除项目' })

    fireEvent.click(screen.getByRole('button', { name: '删除项目' }))
    fireEvent.click(screen.getByRole('button', { name: '删除中…' }))
    expect(removeProject).toHaveBeenCalledTimes(1)

    await act(async () => { pending.reject(new Error('服务端：项目仍被引用')) })
    expect(await screen.findByRole('alert')).toHaveTextContent('服务端：项目仍被引用')
    expect(screen.getByRole('dialog', { name: '删除项目' })).toBeInTheDocument()
  })
})

describe('移动项目到文件夹', () => {
  async function openFolderEditor() {
    const current = { ...project('p1', '项目'), folder: '旧组' }
    seed({ projects: [current] })
    api.listProjects.mockResolvedValue([current])
    await mountView()
    fireEvent.click(screen.getByRole('button', { name: '项目「项目」的更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '移动项目「项目」到文件夹' }))
    const dialog = await screen.findByRole('dialog', { name: '移动到文件夹' })
    expect(dialog).toHaveTextContent('移动到文件夹（留空 = 取消分组）：')
    return screen.getByRole('textbox', { name: '文件夹名称' })
  }

  it('text 保留当前值，取消不请求，确认时按原语义去空格提交', async () => {
    const prompt = vi.spyOn(window, 'prompt')
    const input = await openFolderEditor()
    expect(input).toHaveValue('旧组')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(api.setProjectFolder).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '移动项目「项目」到文件夹' }))
    const nextInput = await screen.findByRole('textbox', { name: '文件夹名称' })
    fireEvent.change(nextInput, { target: { value: '  新组  ' } })
    fireEvent.click(screen.getByRole('button', { name: '移动' }))

    await waitFor(() => expect(api.setProjectFolder).toHaveBeenCalledWith('p1', '新组'))
    expect(prompt).not.toHaveBeenCalled()
  })

  it('异步移动防重复，失败保留真实错误与输入草稿', async () => {
    const pending = deferred<ReturnType<typeof project>>()
    api.setProjectFolder.mockReturnValue(pending.promise)
    const input = await openFolderEditor()
    fireEvent.change(input, { target: { value: '不能丢的草稿' } })
    fireEvent.click(screen.getByRole('button', { name: '移动' }))
    fireEvent.click(screen.getByRole('button', { name: '移动中…' }))
    expect(api.setProjectFolder).toHaveBeenCalledTimes(1)

    await act(async () => { pending.reject(new Error('服务端：文件夹不可用')) })
    expect(await screen.findByRole('alert')).toHaveTextContent('服务端：文件夹不可用')
    expect(input).toHaveValue('不能丢的草稿')
    expect(screen.getByRole('button', { name: '移动' })).toBeEnabled()
  })
})

describe('任务中心入口', () => {
  it('点任务中心调用注入的回调；没注入时不渲染这个入口', async () => {
    const onOpenTasks = vi.fn()
    const view = await mountView({ onOpenTasks })
    fireEvent.click(screen.getByRole('button', { name: '任务中心' }))
    expect(onOpenTasks).toHaveBeenCalledTimes(1)
    view.unmount()

    await mountView()
    expect(screen.queryByRole('button', { name: '任务中心' })).toBeNull()
  })
})

describe('加载 / 错误 / 空列表', () => {
  it('请求失败时显示真实原因，不显示“还没有项目”', async () => {
    api.listProjects.mockRejectedValue(new Error('offline'))
    seed({ projects: [], error: '无法连接服务器' })
    await mountView()

    expect(await screen.findByText('项目列表没能加载')).toBeInTheDocument()
    expect(screen.getByText('无法连接服务器')).toBeInTheDocument()
    expect(screen.queryByText('还没有项目')).toBeNull()
  })

  it('加载中说明在读取，而不是先摆一个空列表结论', async () => {
    // 请求一直没回来：界面必须停在"正在读取"，不能提前宣布空列表
    api.listProjects.mockReturnValue(new Promise(() => {}))
    seed({ projects: [], loading: true })
    await mountView()

    expect(screen.getByText('正在读取项目…')).toBeInTheDocument()
    expect(screen.queryByText('还没有项目')).toBeNull()
  })

  it('确实没有项目时才给空态与创建入口', async () => {
    api.listProjects.mockResolvedValue([])
    seed({ projects: [] })
    await mountView()

    expect(await screen.findByText('还没有项目')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '创建第一个项目' })).toBeInTheDocument()
    expect(screen.queryByText('项目列表没能加载')).toBeNull()
  })

  it('有项目时出现过的错误不冒充列表为空，而是单独一条可关闭提示', async () => {
    seed({ error: '服务器暂时不可用' })
    await mountView()

    expect(await screen.findByText('服务器暂时不可用')).toBeInTheDocument()
    expect(screen.getByText('项目')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    expect(screen.queryByText('服务器暂时不可用')).toBeNull()
  })
})


describe('项目总览入口', () => {
  it('卡片上有「总览」按钮，点了打开该项目的总览窗口，关闭后消失', async () => {
    await mountView()

    expect(screen.queryByTestId('po-stub')).toBeNull()
    // 总览收在「更多」菜单里：先开菜单再点
    fireEvent.click(screen.getByRole('button', { name: '项目「项目」的更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: /查看项目「项目」的总览/ }))
    expect(await screen.findByTestId('po-stub')).toHaveAttribute('data-project', 'p1')

    fireEvent.click(screen.getByTestId('po-stub-close'))
    await waitFor(() => expect(screen.queryByTestId('po-stub')).toBeNull())
  })
})

describe('分享链接：能开也要能关（审计 3-3）', () => {
  it('停止分享要二次确认，确认后真的调后端并关掉对话框', async () => {
    api.listProjects.mockResolvedValue([project('p1', '测一测')])
    api.openProjectShare.mockResolvedValue({
      share_token: 'tok-1', share_url: '/#/share/tok-1',
    })
    api.closeProjectShare.mockResolvedValue(undefined)

    render(<ProjectsView onLogout={() => {}} />)
    await screen.findByText('测一测')
    // 分享在"更多操作"菜单里，先开菜单
    fireEvent.click(screen.getByRole('button', { name: '项目「测一测」的更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '分享项目「测一测」' }))

    // 打开分享后出现链接
    const url = await screen.findByRole('textbox', { name: '分享链接' })
    expect((url as HTMLInputElement).value).toContain('/#/share/tok-1')

    // 第一下只是征求意见：此时不能真去删
    fireEvent.click(screen.getByTestId('close-share-start'))
    expect(await screen.findByTestId('close-share-warning')).toHaveTextContent('立刻失效')
    expect(api.closeProjectShare).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('close-share-confirm'))
    await waitFor(() => expect(api.closeProjectShare).toHaveBeenCalledWith('p1'))
    // 关掉之后对话框不该还在
    await waitFor(() => expect(screen.queryByRole('textbox', { name: '分享链接' })).toBeNull())
  })

  it('取消确认不会误关分享', async () => {
    api.listProjects.mockResolvedValue([project('p1', '测一测')])
    api.openProjectShare.mockResolvedValue({
      share_token: 'tok-1', share_url: '/#/share/tok-1',
    })

    render(<ProjectsView onLogout={() => {}} />)
    await screen.findByText('测一测')
    fireEvent.click(screen.getByRole('button', { name: '项目「测一测」的更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '分享项目「测一测」' }))
    await screen.findByRole('textbox', { name: '分享链接' })

    fireEvent.click(screen.getByTestId('close-share-start'))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(api.closeProjectShare).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: '分享链接' })).toBeInTheDocument()
  })

  it('复制分享链接后显示「已复制」确认反馈', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    api.listProjects.mockResolvedValue([project('p1', '测一测')])
    api.openProjectShare.mockResolvedValue({
      share_token: 'tok-1', share_url: '/#/share/tok-1',
    })

    render(<ProjectsView onLogout={() => {}} />)
    await screen.findByText('测一测')
    fireEvent.click(screen.getByRole('button', { name: '项目「测一测」的更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '分享项目「测一测」' }))
    await screen.findByRole('textbox', { name: '分享链接' })

    fireEvent.click(screen.getByRole('button', { name: '复制链接' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '已复制' })).toBeInTheDocument())
    expect(writeText).toHaveBeenCalledTimes(1)
  })
})

describe('侧栏分组、卡片直点与筛选搜索', () => {
  it('点击项目卡片主体可直接打开项目，且侧栏按三组归类', async () => {
    const openProject = vi.spyOn(useProjectStore.getState(), 'openProject').mockResolvedValue()
    await mountView()

    expect(screen.getByText('创作')).toBeInTheDocument()
    expect(screen.getByText('发现与社区')).toBeInTheDocument()
    expect(screen.getByText('账户与记录')).toBeInTheDocument()

    fireEvent.click(screen.getByTitle('项目'))
    await waitFor(() => expect(openProject).toHaveBeenCalledWith('p1'))
  })

  it('项目数 ≥ 2 时显示快速搜索与文件夹筛选，并支持清空筛选', async () => {
    const list = [
      { ...project('p1', '星海第一季'), folder: '短剧' },
      { ...project('p2', '广告片'), folder: '' },
    ]
    seed({ projects: list })
    api.listProjects.mockResolvedValue(list)
    await mountView()

    const search = screen.getByRole('searchbox', { name: '搜索项目' })
    fireEvent.click(screen.getByRole('button', { name: '短剧' }))
    expect(screen.getByTitle('星海第一季')).toBeInTheDocument()
    expect(screen.queryByTitle('广告片')).toBeNull()

    fireEvent.change(search, { target: { value: '不存在的关键词' } })
    expect(screen.getByText('没有匹配的项目')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }))
    expect(screen.getByTitle('星海第一季')).toBeInTheDocument()
    expect(screen.getByTitle('广告片')).toBeInTheDocument()
  })

  it('删除项目确认文案与回收站恢复语义一致', async () => {
    await mountView()
    fireEvent.click(screen.getByRole('button', { name: '项目「项目」的更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '删除项目「项目」' }))
    const dialog = await screen.findByRole('dialog', { name: '删除项目' })
    expect(dialog).toHaveTextContent('移入回收站')
    expect(dialog).not.toHaveTextContent('不可撤销')
  })
})
