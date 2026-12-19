import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useMemo, useRef, useState } from 'react'

import { continueScript, listModels, validateAssets, type ModelDto } from '@/api/client'
import { canvasBinding, isSameBinding, useCanvasStore } from '@/store/canvas'
import { currentToken } from '@/store/identity'

import type { StoryboardForm, StoryboardMode, StoryboardShot } from '../storyboard/planner'
import { characterBlocker, characterCandidates } from '@/canvas/character/characterToStoryboard'
import {
  MAX_MERGED_REFS,
  characterRefIds,
  mergeCharacters,
  type CharacterShotParamsWithRefs,
} from '@/canvas/character/mergeCharacters'

import { MAX_SCRIPT_TOTAL, parseScriptDoc, toStoryboardShots } from './scriptDoc'

import './ScriptPanel.css'

/**
 * 剧本节点的参数区。
 *
 * 三件事，全部按契约 §4：
 * 1. 正文就是节点的 `prompt`（**不新增字段**）：输入框直接写 store，
 *    这样分镜表/字幕/配音这些既有读取方看到的仍是同一个数据源；
 * 2. 场次预览用纯函数 `parseScriptDoc` 现算，失败只报中文错误、不给半成品；
 * 3. 拆镜复用分镜创作已有的受控入口 `insertStoryboard`，自己绝不生成、不扣费。
 */

/** NodeCard 的卡片宽度写死 350：没量到真实尺寸时用它兜底算落点 */
const NODE_FALLBACK_W = 350
/** NodeCard 的 minHeight：同理，量不到高度时按它算下方 */
const NODE_FALLBACK_H = 220
/** 落点相对本节点右下角的间距：留出一个卡距，插入的镜头绝不压在自己身上 */
const SPLIT_GAP = 80

const BINDING_LOST = '拆镜期间画布或账号已变化，未插入任何镜头'
const CATALOG_FAILED = '读不到模型目录，暂时不能拆镜，请稍后重试'
/**
 * 目录**读取失败**时按钮旁边那句话。
 *
 * 必须与 `NO_IMAGE_MODEL`（"后台没有启用的图片模型"）分开写：两件事完全不同 ——
 * 一个是"没问到"，一个是"问到了但没有"。混成一句会让用户去后台找管理员要模型，
 * 而真实成因常常是断网或服务端 5xx。文案里点明出口在顶栏，因为这个面板自己
 * 不带重试按钮（`TopBar` 在 `CanvasPage` 上无条件渲染，剧本节点只可能出现在那里，
 * 所以那个出口一定在屏幕上）。
 */
const CATALOG_UNREADABLE = '读不到模型目录，暂时不能拆镜：点顶栏「模型目录读取失败 · 重试」'
const NO_IMAGE_MODEL = '后台没有启用的图片模型，暂时不能拆镜'
const NO_CANVAS = '画布还没准备好，暂时不能拆镜'
const NODE_GONE = '这个剧本节点已不在画布上，未插入任何镜头'

/**
 * 与 `store/canvas.ts` 里的 `defaultModelFor` 同口径（那个函数是模块私有的，导不出来）。
 *
 * 两边必须同规则：store 在插入时用同一规则给新节点预填默认模型，
 * 这里选别的就会让"面板算出来的模型"和"节点里存着的模型"不一致。
 * 规则：先按 kind，再按积分升序、id 升序取第一条。
 */
function defaultModelFor(models: readonly ModelDto[], kind: 'image' | 'video'): ModelDto | null {
  const list = models.filter((model) => model.kind === kind)
  if (list.length === 0) return null
  const sorted = [...list].sort(
    (a, b) => a.credit_rate - b.credit_rate || a.id.localeCompare(b.id),
  )
  return sorted[0]
}

/** 与 PromptPanel / store 一致的模型标识：同一模型可能挂多个供应商，优先 uid */
function modelKey(model: ModelDto): string {
  return String(model.uid ?? model.id)
}

/**
 * 解析层只产出 `title/prompt/motion`（它不认识镜头 id），
 * 而 `StoryboardForm.shots` 要 id 做窗口内稳定排序 —— 这里按场次序号补上。
 */
function withShotIds(
  shots: readonly { title: string; prompt: string; motion: string }[],
): StoryboardShot[] {
  return shots.map((shot, index) => ({ ...shot, id: `scene-${index + 1}` }))
}

/** 正文字数按 Unicode 码点计，与解析层/服务端同一口径 */
function codePointLength(text: string): number {
  return Array.from(text).length
}

/**
 * 角色候选上补齐**全部**参考图。
 *
 * `characterToShotParams` 只取首张（它服务 R28 的单图路径，不在本轮改动范围），
 * 而一个镜头最多能带 3 张 —— 合并层要知道全部，否则角色卡上的第 2、3 张永远带不出去。
 */
function withAllRefs(
  params: CharacterShotParamsWithRefs,
  refs: readonly string[] | undefined,
): CharacterShotParamsWithRefs {
  return { ...params, referenceAssetIds: refs ?? [] }
}

/**
 * 每行的小字：勾上这个角色到底能带什么。
 *
 * 「有设定 / 无设定」与「参考图 N 张」分开写：用户据此决定要不要先去补角色卡，
 * 而不是拆完才发现三个角色都只带了个名字。
 */
function characterHint(params: CharacterShotParamsWithRefs): string {
  const refs = characterRefIds(params).length
  const context = params.context ? '有设定' : '无设定'
  return refs > 0 ? `${context} · 参考图 ${refs} 张` : `${context} · 无参考图`
}

export function ScriptPanel({ nodeId, data }: { nodeId: string; data: CanvasNodeData }) {
  const nodes = useCanvasStore((s) => s.nodes)
  const updateNodeData = useCanvasStore((s) => s.updateNodeData)
  const models = useCanvasStore((s) => s.models)
  const modelsLoaded = useCanvasStore((s) => s.modelsLoaded)
  /** 上一次拉目录失败的原因（空串 = 没出错）；用来区分"没问到"和"问到了但没有" */
  const modelsError = useCanvasStore((s) => s.modelsError)
  const loadModels = useCanvasStore((s) => s.loadModels)

  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  /**
   * 带哪几个角色卡拆镜（空 = 不带，与 R28 之前的行为完全一致）。
   *
   * 存的是"勾了谁"而不是"第几个"：契约 §4 只按画布顺序展开，不做拖拽重排，
   * 所以勾选先后不参与渲染顺序，删掉再勾也不会把顺序打乱。
   */
  const [characterIds, setCharacterIds] = useState<readonly string[]>([])
  const [splitting, setSplitting] = useState(false)
  const [continuing, setContinuing] = useState(false)
  /** 挡住连点：拆镜要 await 目录，两次点击会插两批镜头 */
  const lockRef = useRef(false)
  /** 组件是否还挂着：卸载后迟到的响应不许再写状态 */
  const aliveRef = useRef(true)

  useEffect(() => {
    // StrictMode 下 effect 会 setup → cleanup → setup 走两遍，必须重新挂上
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  /**
   * 目录只用来**提前**给出"能不能拆"的提示；真正的校验在点击时用 `listModels()` 重读。
   * `modelsLoaded` 为真就不再自动重读，免得每个剧本节点挂载都打一次接口。
   */
  useEffect(() => {
    if (!modelsLoaded) void loadModels()
  }, [modelsLoaded, loadModels])

  // 以 store 里的节点为准：节点卡可能还在用上一帧的 props 渲染
  const liveData = nodes.find((node) => node.id === nodeId)?.data ?? data
  const text = liveData.prompt ?? ''

  const parsed = useMemo(() => parseScriptDoc(text), [text])
  const sceneCount = parsed.ok ? parsed.doc.scenes.length : 0
  const hasScenes = parsed.ok && sceneCount >= 1

  const characters = useMemo(() => {
    const dataById = new Map(nodes.map((node) => [node.id, node.data]))
    return characterCandidates(nodes).map((item) => ({
      ...item,
      params: withAllRefs(item.params, dataById.get(item.id)?.refAssetIds),
    }))
  }, [nodes])

  /** 按画布顺序展开的已选角色：勾选顺序不参与（契约 §4） */
  const picked = useMemo(
    () => characters.filter((item) => characterIds.includes(item.id)),
    [characters, characterIds],
  )
  const merged = useMemo(() => mergeCharacters(picked.map((item) => item.params)), [picked])
  /** 勾上了但还没填东西的角色：先说清楚，别等拆完才发现什么都没带上（R28 的提示沿用） */
  const characterNotes = picked
    .map((item) => characterBlocker(item.params))
    .filter((note) => note !== '')

  const imageModel = defaultModelFor(models, 'image')
  /**
   * "正在读"只在**还没有结论**时成立。
   *
   * `modelsLoaded` 只回答"试过了没"：失败时它一直是 false（`loadModels` 失败不再
   * 置真，见 store 的 `modelsError`），所以只看它会把这个面板永久卡在
   * "正在读取模型目录…"、拆镜按钮永久禁用 —— 用户等一个永远不会到的回执。
   * 加上 `&& !modelsError` 之后，失败是一种**终态**，配上 `CATALOG_UNREADABLE` 指明出路。
   */
  const loadingCatalog = !modelsLoaded && !modelsError

  /**
   * 不能拆的原因按"用户当下能改什么"排序：先看正文，再看模型目录。
   * 只在按钮不可用时展示；可用时显示为空，界面上不留无意义的灰字。
   *
   * 目录相关的三态必须互斥且各自说清：正在读（还没有结论）/ 读失败（`modelsError`）/
   * 读到了但没有可用图片模型。"正在读"排在最前是因为 `loadingCatalog` 已经把
   * 失败排除掉了 —— **先判 `loadingCatalog` 还是先判 `modelsError` 不影响结果，
   * 但只有前者能让 `&& !modelsError` 这一半真正承重**：去掉它，失败态会立刻
   * 退回"正在读取模型目录…"（`ScriptPanelCatalog.test.tsx` 拿变异锁住了这一点）。
   *
   * 失败文案只在"没有可用图片模型"这一支里出现：如果目录是旧的成功结果
   * （有 image 模型、这次刷新失败），按钮本来就点得动，不该在它旁边喊"读不到"。
   */
  const reason = !hasScenes
    ? '正文还没有可拆的场次：用标题行或空行分场后才有镜头'
    : loadingCatalog
      ? '正在读取模型目录…'
      : !imageModel
        ? (modelsError ? CATALOG_UNREADABLE : NO_IMAGE_MODEL)
        : merged.blocker
  const canSplit = hasScenes && !loadingCatalog && Boolean(imageModel)
    && !merged.blocker && !splitting

  function toggleCharacter(id: string) {
    setCharacterIds((prev) => (
      prev.includes(id) ? prev.filter((one) => one !== id) : [...prev, id]
    ))
  }

  async function continueStory() {
    if (continuing) return
    const content = (liveData.prompt ?? '').trim()
    if (!content) {
      setNotice({ tone: 'error', text: '请先写一段剧本再续写' })
      return
    }
    setContinuing(true)
    setNotice(null)
    try {
      const res = await continueScript(content)
      updateNodeData(nodeId, { prompt: content + '\n\n' + res.continuation })
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof Error ? err.message : '续写失败' })
    } finally {
      setContinuing(false)
    }
  }

  async function split() {
    if (lockRef.current || !canSplit || !parsed.ok) return
    // 正文与解析结果在这一刻冻结：await 期间用户继续打字，不能拼出两个版本的镜头
    const doc = parsed.doc
    const script = text
    const node = useCanvasStore.getState().nodes.find((item) => item.id === nodeId)
    if (!node) {
      setNotice({ tone: 'error', text: NODE_GONE })
      return
    }
    const bindingAtStart = canvasBinding()
    if (!bindingAtStart) {
      setNotice({ tone: 'error', text: NO_CANVAS })
      return
    }
    const tokenAtStart = currentToken()
    /** 现读现比：会话 / 画布 / 保存世代 / 画布世代 / 本机 token 任一变化都算丢了上下文 */
    const lost = () => !isSameBinding(bindingAtStart) || currentToken() !== tokenAtStart

    lockRef.current = true
    setSplitting(true)
    setNotice(null)
    try {
      let catalog: ModelDto[]
      try {
        catalog = await listModels()
      } catch {
        if (!aliveRef.current) return
        setNotice({ tone: 'error', text: lost() ? BINDING_LOST : CATALOG_FAILED })
        return
      }
      // 第 1 次 await 之后：目录已经回来，但画布可能已经换了人
      if (!aliveRef.current) return
      if (lost()) {
        setNotice({ tone: 'error', text: BINDING_LOST })
        return
      }

      const image = defaultModelFor(catalog, 'image')
      if (!image) {
        setNotice({ tone: 'error', text: NO_IMAGE_MODEL })
        return
      }
      /**
       * 视频镜头接的是本镜头刚生成的图片，`planStoryboard` 因此要求视频模型支持参考图。
       * 挑不到支持参考图的 video 模型就当"没有视频模型"退回纯图片模式 ——
       * 硬塞一个不支持的模型会让整批被拦下（"所选视频模型不支持参考图"），
       * 用户一个镜头都拿不到。
       */
      const video = defaultModelFor(
        catalog.filter((model) => model.supports_reference === true),
        'video',
      )
      const mode: StoryboardMode = video ? 'image-video' : 'image'
      /**
       * 带角色拆镜：合并后的设定进 context（会拼进每条图片 prompt）、合并后的参考图进
       * referenceAssetIds（写进每个图片节点的 ref_asset_ids）。这两个都是分镜层本来就有的
       * 字段 —— 不新增存储，拆镜链路一个字都不用改。
       *
       * 单角色时 `merged.context` 就是设定原文（不带【角色：X】标记），与 R28 完全一致；
       * 一个都没勾时 context 是空串、参考图字段一个都不传 —— 也就是 R28 之前的行为。
       */
      const form: StoryboardForm = {
        script,
        context: merged.context,
        mode,
        imageModelId: modelKey(image),
        videoModelId: video ? modelKey(video) : '',
        shots: withShotIds(toStoryboardShots(doc)),
        ...(merged.referenceAssetIds.length > 0
          ? { referenceAssetIds: merged.referenceAssetIds }
          : {}),
      }

      // 落点现算：await 期间节点可能被拖动或已被量出真实尺寸
      const current = useCanvasStore.getState().nodes.find((item) => item.id === nodeId)
      if (!current) {
        setNotice({ tone: 'error', text: NODE_GONE })
        return
      }
      const origin = {
        x: current.position.x + (current.measured?.width ?? NODE_FALLBACK_W) + SPLIT_GAP,
        y: current.position.y + (current.measured?.height ?? NODE_FALLBACK_H) + SPLIT_GAP,
      }

      // 插入前最后一次取绑定：store 内还会再比一次，这里先把"已经变了"讲清楚
      const binding = canvasBinding()
      if (!binding || lost()) {
        setNotice({ tone: 'error', text: BINDING_LOST })
        return
      }
      /**
       * 有参考图时必须**逐张**做归属校验：`insertStoryboard` 要求带着"本次校验过的证明"
       * 进来，缺任一张整批拒绝（R18 定的规则，防的是拿别人的素材当参考图）。
       * 一张张比对而不是"有一张对就算过" —— 漏掉的那张会被原样写进节点参数。
       */
      let proofs: Awaited<ReturnType<typeof validateAssets>> | undefined
      const refIds = merged.referenceAssetIds
      if (refIds.length > 0) {
        let validated: Awaited<ReturnType<typeof validateAssets>>
        try {
          validated = await validateAssets([...refIds])
        } catch {
          setNotice({ tone: 'error', text: '角色参考图没通过归属校验，未插入任何镜头' })
          return
        }
        if (!aliveRef.current) return
        const missing = refIds.filter(
          (id) => !validated.some((item) => item.id === id && item.kind === 'image'),
        )
        if (missing.length > 0) {
          // 指到具体第几张：三个角色里错一张，用户得知道该去重挑哪张
          const at = refIds.indexOf(missing[0]) + 1
          setNotice({
            tone: 'error',
            text: refIds.length > 1
              ? `第 ${at} 张角色参考图已不存在或不属于当前账号，未插入任何镜头`
              : '角色参考图已不存在或不属于当前账号，未插入任何镜头',
          })
          return
        }
        proofs = validated
      }
      const result = useCanvasStore
        .getState()
        .insertStoryboard(form, origin, catalog, binding, proofs)
      if (!aliveRef.current) return
      if (!result.ok) {
        setNotice({ tone: 'error', text: result.message ?? '拆镜失败，画布未改动' })
        return
      }
      setNotice({ tone: 'ok', text: `已拆成 ${form.shots.length} 个镜头（可撤销）` })
    } finally {
      lockRef.current = false
      if (aliveRef.current) setSplitting(false)
    }
  }

  return (
    <div className="sp-panel nodrag nopan">
      <label className="sp-field">
        <span className="sp-label">
          剧本正文
          <span className="sp-dim"> ≤ {MAX_SCRIPT_TOTAL} 字 · 标题行或空行分场</span>
        </span>
        <textarea
          className="sp-input"
          data-testid="sp-script"
          aria-label="剧本正文"
          value={text}
          rows={4}
          placeholder={'第一场：雨夜的巷口\n她把伞收了起来\n\n第二场：天台'}
          onChange={(event) => updateNodeData(nodeId, { prompt: event.target.value })}
        />
      </label>

      <button
        type="button"
        className="sp-continue"
        data-testid="sp-continue"
        onClick={() => void continueStory()}
        disabled={continuing || !text.trim()}
      >
        {continuing ? '续写中…' : '✨ AI 续写'}
      </button>

      {parsed.ok ? (
        <div className="sp-preview" data-testid="sp-preview">
          <div className="sp-count" data-testid="sp-count">
            {sceneCount} 场 · {parsed.doc.source === 'heading' ? '按标题行分场' : '按空行分场'}
          </div>
          <ul className="sp-scenes">
            {parsed.doc.scenes.map((scene) => (
              <li key={scene.index} className="sp-scene" data-testid={`sp-scene-${scene.index}`}>
                <span className="sp-scene-no">{scene.index}</span>
                <span className="sp-scene-title" title={scene.title}>{scene.title}</span>
                <span className="sp-scene-meta">
                  {codePointLength(scene.body)} 字 · 台词 {scene.dialogue.length} 条
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        /* 解析失败只报错：半成品预览会让人以为已经可以拆镜 */
        <div className="sp-error" role="alert" data-testid="sp-error">
          {parsed.message}
        </div>
      )}

      {characters.length > 0 && (
        <div className="sp-field">
          <span className="sp-label">
            带角色拆镜
            <span className="sp-dim">可选；可多选，设定与参考图会带到每个镜头</span>
          </span>
          {/* 画布上每个角色一行：勾选顺序不参与，展开顺序就是画布顺序（契约 §4） */}
          <ul className="sp-scenes" data-testid="sp-characters" aria-label="带角色拆镜">
            {characters.map((item) => (
              <li key={item.id}>
                <label className="sp-scene">
                  <input
                    type="checkbox"
                    data-testid={`sp-char-${item.id}`}
                    checked={characterIds.includes(item.id)}
                    onChange={() => toggleCharacter(item.id)}
                  />
                  <span className="sp-scene-title" title={item.label}>{item.label}</span>
                  <span className="sp-scene-meta">{characterHint(item.params)}</span>
                </label>
              </li>
            ))}
          </ul>
          {picked.length > 0 && (
            <div className="sp-count" data-testid="sp-character-summary">
              已选 {picked.length} 个角色 · 参考图 {merged.referenceAssetIds.length} 张
              {merged.droppedRefs > 0 && (
                <span className="sp-dim">
                  （另有 {merged.droppedRefs} 张因超出 {MAX_MERGED_REFS} 张上限被略过）
                </span>
              )}
            </div>
          )}
          {merged.blocker && (
            <div className="sp-error" data-testid="sp-character-blocker" role="alert">
              {merged.blocker}
            </div>
          )}
          {characterNotes.length > 0 && (
            <span className="sp-reason" data-testid="sp-character-reason">
              {characterNotes.join('；')}
            </span>
          )}
        </div>
      )}

      <div className="sp-row">
        <button
          type="button"
          className="sp-split"
          data-testid="sp-split"
          disabled={!canSplit}
          title={canSplit ? '按场次建图片/视频节点（不生成、不扣费）' : reason}
          onClick={() => void split()}
        >
          {splitting ? '拆镜中…' : sceneCount >= 1 ? `拆成 ${sceneCount} 个镜头` : '拆成镜头'}
        </button>
        {reason && <span className="sp-reason" data-testid="sp-reason">{reason}</span>}
      </div>

      {notice && (
        <div
          className={notice.tone === 'ok' ? 'sp-notice' : 'sp-notice sp-notice--error'}
          data-testid="sp-notice"
          role={notice.tone === 'ok' ? 'status' : 'alert'}
        >
          {notice.text}
        </div>
      )}
    </div>
  )
}
