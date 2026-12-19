import { create } from 'zustand'

import { useCanvasStore } from '@/store/canvas'

import {
  ApiError,
  copyProject,
  createProject,
  deleteCanvas,
  deleteProject,
  renameCanvas,
  getCanvas,
  getProjectCanvas,
  listCanvases,
  listProjects,
  makeCanvas,
  type CanvasState,
  type CanvasSummary,
  type Project,
} from '@/api/client'
import { currentIdentity, sessionKey } from '@/store/identity'

type View = 'projects' | 'canvas' | 'market' | 'characters' | 'recycle' | 'explore' | 'events' | 'courses' | 'voices' | 'profile'

export interface CanvasLeaveConfirmationRequest {
  description: string
  confirmLabel: string
}

type CanvasLeaveConfirmationHandler = (request: CanvasLeaveConfirmationRequest) => Promise<boolean>

let canvasLeaveConfirmationHandler: CanvasLeaveConfirmationHandler | null = null

export function registerCanvasLeaveConfirmation(handler: CanvasLeaveConfirmationHandler) {
  canvasLeaveConfirmationHandler = handler
  return () => {
    if (canvasLeaveConfirmationHandler === handler) canvasLeaveConfirmationHandler = null
  }
}

/**
 * 切走画布/项目之前的内容保护。
 *
 * 保存失败且本机草稿也没写进去时，必须由用户确认"这些编辑不要了"，
 * 不能因为切换动作就把未保存工作静默丢掉。
 */
async function canLeaveCurrentCanvas(): Promise<boolean> {
  const result = await useCanvasStore.getState().prepareLeaveCanvas()
  if (result.ok) return true
  if (!canvasLeaveConfirmationHandler) return false
  return canvasLeaveConfirmationHandler({
    description: `画布没能保存到服务器（${result.reason ?? '原因未知'}），本机备份也没有写入成功。`
      + '继续切换会丢失这些编辑，仍要继续？',
    confirmLabel: '仍要继续',
  })
}

/**
 * 启动流程的序号：换账号/重试都会 +1，旧启动流程的响应一律丢弃，
 * 否则慢的那一次启动会把新账号的项目列表和画布写到界面上。
 */
let bootSequence = 0

/**
 * 定位导航的序号：每次 openTaskTarget（以及主动切画布/退出）都会 +1，
 * 早发晚到的旧导航结果一律丢弃——否则慢的那次会把用户带到他没点的那张图。
 */
let navigationSequence = 0
/** 预取/焦点请求的 id：只用于"同一次导航"的身份比对，不用来作废导航 */
let targetRequestSequence = 0

/** loading 的所有权令牌：只有当前的 loading 拥有者能把它关掉 */
let loadingSequence = 0

/** 定位请求可被调用方（弹窗）用 signal 作废：关闭弹窗即在飞请求失效 */
export interface TaskTargetOptions {
  signal?: AbortSignal
}

const TARGET_GONE = '目标已删除或不可访问'
const NAV_CANCELLED = '已取消定位'
const NAV_STALE = '期间账号或页面已变化，已取消定位'

function readToken(): string | null {
  try {
    return localStorage.getItem('huabu_token')
  } catch {
    return null
  }
}

/**
 * 一次导航所属的「登录会话」。
 *
 * **必须带上 token**：同账号重新登录时 `sessionKey`（server + userId）完全不变，
 * 但旧登录态发出的请求已经不该再写界面。token 只在本函数的返回值里短暂停留，
 * 不落 state、不写日志、不进任何持久键。
 */
interface NavigationSession {
  key: string
  token: string | null
}

function navigationSession(): NavigationSession {
  return { key: sessionKey(currentIdentity()), token: readToken() }
}

function sameNavigationSession(session: NavigationSession): boolean {
  const now = navigationSession()
  return now.key === session.key && now.token === session.token
}

/**
 * 预取画布：定位成功后同步交给 CanvasPage，避免它再 GET 一次。
 *
 * `state === null` 是**显式 handoff**：目标画布的内容已经在画布 store 里
 * （典型场景：从项目页回到刚才那张有未保存编辑的图）。此时 CanvasPage
 * 既不 GET、也不 loadFromServer，只保留本地内容。
 * 普通导航（打开项目/启动/切画布）永远不带这个标记，仍走原来的重新加载路径。
 */
export interface PreparedCanvas {
  canvasId: string
  state: CanvasState | null
  requestId: number
}

/** 一次性节点焦点：Canvas 在正确的图上消费后清空 */
export interface PendingTaskFocus {
  canvasId: string
  nodeId: string
  requestId: number
}

export interface TaskTargetResult {
  ok: boolean
  message?: string
}

/**
 * 复制/删除/重命名这类**动作**的失败出口。
 *
 * store 不在 React 树里，自己弹不出 FormDialog：这里只记标题与服务端原文，
 * 由 `ProjectFailureDialog` 订阅后展示。列表级错误仍走 `error` 横幅，
 * 两者分开，避免同一个失败被横幅和弹窗同时播报。
 */
export interface ProjectFailure {
  title: string
  message: string
}

interface ProjectStore {
  view: View
  projects: Project[]
  projectId: string | null
  canvases: CanvasSummary[]
  canvasId: string | null
  loading: boolean
  error: string
  failure: ProjectFailure | null
  dismissFailure: () => void
  boot: () => Promise<void>
  retryBoot: () => Promise<void>
  reset: () => void
  loadProjects: () => Promise<void>
  openProject: (id: string) => Promise<void>
  newProject: () => Promise<void>
  duplicateProject: (id: string) => Promise<void>
  removeProject: (id: string) => Promise<void>
  openCanvas: (id: string) => Promise<void>
  refreshCanvases: () => Promise<void>
  removeCanvas: (id: string) => Promise<void>
  renameCanvas: (id: string, name: string) => Promise<void>
  newCanvas: () => Promise<void>
  goHome: () => void
  goMarket: () => void
  goCharacters: () => void
  goRecycle: () => void
  goExplore: () => void
  goEvents: () => void
  goCourses: () => void
  goVoices: () => void
  goProfile: () => void
  backToProjects: () => void
  bumpCanvasList: (c: CanvasSummary) => void
  /** 定位任务目标：复用未保存保护，成功时同步提交 project/canvas 与预取状态 */
  preparedCanvas: PreparedCanvas | null
  pendingTaskFocus: PendingTaskFocus | null
  openTaskTarget: (
    projectId: string,
    canvasId: string,
    nodeId: string,
    options?: TaskTargetOptions,
  ) => Promise<TaskTargetResult>
  clearPreparedCanvas: (requestId?: number) => void
  clearPendingTaskFocus: (requestId?: number) => void
  /** 顶栏刷新/错误态重载等显式刷新：在任何 await 之前作废在飞的任务定位 */
  cancelTaskNavigation: () => void
}

export const useProjectStore = create<ProjectStore>((set, get) => {
  /**
   * 主动导航的**意图点**：在任何 `await` 之前调用。
   *
   * 只加在导航真正"开始"的那一刻才有意义——放在 await 之后，慢返回的定位结果
   * 就能赶在新导航落地前写进 store（例如刚新建的画布被旧任务导航顶掉）。
   * 这里只作废在飞的定位与它的预取/焦点，**不跳过 `canLeaveCurrentCanvas`**：
   * 未保存保护仍由各导航动作自己 await 并尊重用户取消。
   */
  const beginNavigation = () => {
    navigationSequence++
    // 作废在飞导航的同时把"加载中"收掉：被作废的请求不再有权清理它
    loadingSequence++
    set({ preparedCanvas: null, pendingTaskFocus: null, loading: false })
  }

  /**
   * 动作失败只在「还是同一次导航、同一个会话」时落地。
   *
   * 退出登录/换账号会先 `beginNavigation()` + 清空 failure；如果请求在 reset 之后才失败，
   * 无条件写回就会把上一个账号的错误原文弹给下一个账号。
   */
  const failIfCurrent = (seq: number, session: NavigationSession, title: string, message: string) => {
    if (seq !== navigationSequence || !sameNavigationSession(session)) return
    set({ failure: { title, message } })
  }

  return {
  view: 'canvas',
  projects: [],
  projectId: null,
  canvases: [],
  canvasId: null,
  loading: false,
  error: '',
  failure: null,
  preparedCanvas: null,
  pendingTaskFocus: null,

  boot: async () => {
    const seq = ++bootSequence
    beginNavigation()
    set({ loading: true, error: '', failure: null })
    try {
      let list = await listProjects()
      if (seq !== bootSequence) return
      if (list.length === 0) {
        const created = await createProject('我的项目')
        if (seq !== bootSequence) return
        list = [created]
      }
      const first = list[0]
      const canvases = await listCanvases(first.id)
      if (seq !== bootSequence) return
      const state = await getProjectCanvas(first.id)
      if (seq !== bootSequence) return
      set({
        projects: list,
        projectId: first.id,
        canvases,
        canvasId: state.canvas_id,
        view: 'canvas',
        error: '',
        // 启动/new boot 是一次主动导航：上一次定位的预取与焦点一律作废
        preparedCanvas: null,
        pendingTaskFocus: null,
      })
    } catch (err) {
      // 启动失败必须留下真实原因：调用方据此显示错误页与重试，而不是给一张空白画布
      if (seq !== bootSequence) return
      set({ error: err instanceof Error && err.message ? err.message : '加载失败' })
    } finally {
      if (seq === bootSequence) set({ loading: false })
    }
  },

  /** 启动/打开失败后的重试入口 */
  retryBoot: async () => {
    await get().boot()
  },

  /** 退出登录时清空，避免把上一个账号的项目列表留在界面上 */
  reset: () => {
    bootSequence++
    beginNavigation()
    set({
      view: 'projects',
      projects: [],
      projectId: null,
      canvases: [],
      canvasId: null,
      loading: false,
      error: '',
      failure: null,
      preparedCanvas: null,
      pendingTaskFocus: null,
    })
  },

  loadProjects: async () => {
    try {
      set({ projects: await listProjects() })
    } catch {
      /* 保留旧列表 */
    }
  },

  openProject: async (id) => {
    // 意图点：打开项目的动作一开始就作废在飞定位，然后才做未保存保护
    beginNavigation()
    if (!(await canLeaveCurrentCanvas())) return
    set({ loading: true, error: '' })
    try {
      const canvases = await listCanvases(id)
      const state = await getProjectCanvas(id)
      set({
        projectId: id,
        canvases,
        canvasId: state.canvas_id,
        view: 'canvas',
        preparedCanvas: null,
        pendingTaskFocus: null,
      })
    } catch (err) {
      set({ error: err instanceof Error ? err.message : '打开项目失败' })
    } finally {
      set({ loading: false })
    }
  },

  newProject: async () => {
    beginNavigation()
    const created = await createProject('未命名项目')
    await get().loadProjects()
    await get().openProject(created.id)
  },

  duplicateProject: async (id) => {
    beginNavigation()
    const seq = navigationSequence
    const session = navigationSession()
    try {
      await copyProject(id)
    } catch (err) {
      failIfCurrent(seq, session, '复制项目失败', err instanceof Error && err.message ? err.message : '复制项目失败')
      return
    }
    await get().loadProjects()
  },

  removeProject: async (id) => {
    beginNavigation()
    const seq = navigationSequence
    const session = navigationSession()
    try {
      await deleteProject(id)
    } catch (err) {
      failIfCurrent(seq, session, '删除项目失败', err instanceof Error && err.message ? err.message : '删除项目失败')
      return
    }
    let rest: Project[]
    try {
      rest = await listProjects()
    } catch {
      // 删除已经成功了：列表刷新失败不能反过来报「删除失败」，否则确认框会鼓励用户再删一次。
      rest = get().projects.filter((p) => p.id !== id)
    }
    set({ projects: rest })
    if (rest.length === 0) {
      set({ view: 'projects', projectId: null, canvases: [], canvasId: null })
      return
    }
    await get().openProject(rest[0].id)
  },

  openCanvas: async (id) => {
    if (!get().projectId) return
    if (id === get().canvasId) return
    // 意图点：动手切之前就作废在飞定位（保存可能要等，不能等它等完）
    beginNavigation()
    if (!(await canLeaveCurrentCanvas())) return
    set({ canvasId: id })
  },

  removeCanvas: async (id) => {
    const { canvases, canvasId } = get()
    if (canvases.length <= 1) return
    beginNavigation()
    const seq = navigationSequence
    const session = navigationSession()
    try {
      await deleteCanvas(id)
    } catch (err) {
      // 404 说明这块画布已经被删掉了（别的窗口/别的运营操作过），按幂等处理
      if (!(err instanceof ApiError && err.status === 404)) {
        failIfCurrent(seq, session, '删除画布失败', err instanceof Error && err.message ? err.message : '删除画布失败')
        return
      }
    }
    const rest = canvases.filter((c) => c.id !== id)
    set({
      canvases: rest,
      canvasId: canvasId === id ? rest[0]?.id ?? null : canvasId,
      error: '',
    })
  },

  renameCanvas: async (id, name) => {
    const trimmed = name.trim()
    if (!trimmed) return
    const seq = navigationSequence
    const session = navigationSession()
    try {
      const updated = await renameCanvas(id, trimmed)
      // 迟到的重命名结果同样不能写进另一个项目/账号的画布列表
      if (seq !== navigationSequence || !sameNavigationSession(session)) return
      set((s) => ({
        canvases: s.canvases.map((c) => (c.id === id ? { ...c, name: updated.name } : c)),
      }))
    } catch (err) {
      failIfCurrent(seq, session, '重命名画布失败', err instanceof Error && err.message ? err.message : '重命名失败')
    }
  },

  dismissFailure: () => set({ failure: null }),

  refreshCanvases: async () => {
    const { projectId, canvasId } = get()
    if (!projectId) return
    beginNavigation()
    try {
      const list = await listCanvases(projectId)
      // 当前画布已不存在（被别处删掉）时切到第一块
      const stillThere = list.some((c) => c.id === canvasId)
      set({
        canvases: list,
        canvasId: stillThere ? canvasId : list[0]?.id ?? null,
      })
    } catch {
      /* 拉取失败保留旧列表 */
    }
  },

  newCanvas: async () => {
    const { projectId, canvases } = get()
    if (!projectId) return
    beginNavigation()
    // 用「最大编号 + 1」，避免删掉中间某个画布后出现重名
    const maxNum = canvases.reduce((max, c) => {
      const m = /^画布\s*(\d+)$/.exec(c.name)
      return m ? Math.max(max, Number(m[1])) : max
    }, 0)
    const created = await makeCanvas(projectId, `画布 ${maxNum + 1}`)
    set({ canvases: [...canvases, created], canvasId: created.id })
  },

  goHome: () => {
    beginNavigation()
    set({ view: 'projects' })
  },

  goMarket: () => {
    beginNavigation()
    set({ view: 'market' })
  },

  goCharacters: () => {
    beginNavigation()
    set({ view: 'characters' })
  },

  goRecycle: () => {
    beginNavigation()
    set({ view: 'recycle' })
  },

  goExplore: () => {
    beginNavigation()
    set({ view: 'explore' })
  },

  goEvents: () => {
    beginNavigation()
    set({ view: 'events' })
  },

  goCourses: () => {
    beginNavigation()
    set({ view: 'courses' })
  },

  goVoices: () => {
    beginNavigation()
    set({ view: 'voices' })
  },

  goProfile: () => {
    beginNavigation()
    set({ view: 'profile' })
  },

  backToProjects: () => {
    get().goHome()
  },

  bumpCanvasList: (c) =>
    set((s) => ({ canvases: s.canvases.some((x) => x.id === c.id) ? s.canvases : [...s.canvases, c] })),

  /**
   * 从任务中心跳回原画布节点。
   *
   * 与 `openProject`/`openCanvas` 的区别（也是不能简单串联它们的原因）：
   * - 先过 `canLeaveCurrentCanvas`：用户取消未保存确认就**什么都不请求**、位置不变；
   * - 明确请求目标项目 + 目标画布，而不是"项目首图"；
   * - 成功时把 `CanvasState` 一起提交成 `preparedCanvas`，让 CanvasPage 直接消费，
   *   不再发第二次 GET（第二次 GET 若 404 会把它带去别的图）；
   * - 已在目标画布时不重新拉取，保留本地未保存内容，只设置焦点。
   *
   * 所有 await 之后都重新核对"导航序号 + 会话（服务器 + 用户）"：
   * 换账号、同账号重新登录、以及"点了另一个任务"的旧结果都不会落地。
   */
  openTaskTarget: async (projectId, canvasId, nodeId, options) => {
    // 定位本身也是一次导航：意图点先作废旧定位，再按"这次"的会话/序号校验
    const seq = ++navigationSequence
    const session = navigationSession()
    const signal = options?.signal
    // 弹窗关闭（signal abort）与序号/会话一样，都必须让**尚未提交**的定位失效
    const alive = () => seq === navigationSequence
      && sameNavigationSession(session)
      && !signal?.aborted
    set({ preparedCanvas: null, pendingTaskFocus: null })

    // 目标画布已经是**当前已装载的内容**（典型场景：从项目页回到刚才那张图）。
    // 这里绝不能重新 GET：那会用服务器内容覆盖本地未保存的编辑。
    // 只补画布列表（元数据）与 projectId，让顶栏/画布页落在正确的项目与画布上。
    if (useCanvasStore.getState().canvasId === canvasId) {
      try {
        // 同一个项目里只是从项目页回到这张图：画布列表本来就是对的，不再发任何请求
        const sameProject = get().projectId === projectId
        const canvases = sameProject ? get().canvases : await listCanvases(projectId)
        if (!alive()) return { ok: false, message: NAV_STALE }
        if (!canvases.some((c) => c.id === canvasId)) return { ok: false, message: TARGET_GONE }
        const requestId = ++targetRequestSequence
        set({
          projectId,
          canvases,
          canvasId,
          view: 'canvas',
          error: '',
          // 显式 handoff：内容已在本地，告诉 CanvasPage"别 GET、别 loadFromServer"
          preparedCanvas: { canvasId, state: null, requestId },
          pendingTaskFocus: { canvasId, nodeId, requestId },
        })
        return { ok: true }
      } catch (err) {
        if (!alive()) return { ok: false, message: NAV_STALE }
        if (err instanceof ApiError && err.status === 404) return { ok: false, message: TARGET_GONE }
        return {
          ok: false,
          message: err instanceof Error && err.message ? err.message : '定位失败',
        }
      }
    }

    if (!(await canLeaveCurrentCanvas())) return { ok: false, message: NAV_CANCELLED }
    if (!alive()) return { ok: false, message: NAV_STALE }

    // loading 归这次请求所有：被作废时既不清理别人的，也不留给别人清理自己的
    const loadingToken = ++loadingSequence
    set({ loading: true, error: '' })
    try {
      const canvases = await listCanvases(projectId)
      if (!alive()) return { ok: false, message: NAV_STALE }
      if (!canvases.some((c) => c.id === canvasId)) return { ok: false, message: TARGET_GONE }

      const state = await getCanvas(canvasId)
      if (!alive()) return { ok: false, message: NAV_STALE }
      if (state.canvas_id !== canvasId) return { ok: false, message: TARGET_GONE }

      const requestId = ++targetRequestSequence
      set({
        projectId,
        canvases,
        canvasId,
        view: 'canvas',
        error: '',
        preparedCanvas: { canvasId, state, requestId },
        pendingTaskFocus: { canvasId, nodeId, requestId },
      })
      return { ok: true }
    } catch (err) {
      if (!alive()) return { ok: false, message: NAV_STALE }
      if (err instanceof ApiError && err.status === 404) return { ok: false, message: TARGET_GONE }
      return {
        ok: false,
        message: err instanceof Error && err.message ? err.message : '定位失败',
      }
    } finally {
      if (loadingSequence === loadingToken) set({ loading: false })
    }
  },

  clearPreparedCanvas: (requestId) => {
    const current = get().preparedCanvas
    if (requestId !== undefined && current && current.requestId !== requestId) return
    set({ preparedCanvas: null })
  },

  clearPendingTaskFocus: (requestId) => {
    const current = get().pendingTaskFocus
    if (requestId !== undefined && current && current.requestId !== requestId) return
    set({ pendingTaskFocus: null })
  },

  cancelTaskNavigation: () => {
    // 与 beginNavigation 同语义：显式刷新开始 = 一次新的导航意图
    beginNavigation()
  },
  }
})
