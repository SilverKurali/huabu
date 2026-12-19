import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { fetchAssetBlobData, type ModelDto } from '@/api/client'
import { modelCreditLabel } from '@/canvas/balances'
import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { readGridSplitContext } from '@/canvas/grid-split/saveGridSplit'
import { useCanvasStore } from '@/store/canvas'

import { IMAGE_SHOT_COUNT, estimateImageShot, type ShotWallet } from './imageShotCost'
import { ImageShotPrice } from './ImageShotPrice'
import {
  DEFAULT_MULTI_ANGLE,
  LENS_LABEL,
  MULTI_ANGLE_PRESETS,
  buildMultiAnglePrompt,
  describeMultiAngle,
  getMultiAngleShot,
  readMultiAngleSettings,
  type MultiAngleLens,
  type MultiAngleSettings,
} from './imageMultiAngle'
import {
  DEFAULT_LIGHTING_SETTINGS,
  LIGHTING_PRESETS,
  buildLightingPrompt,
  describeLighting,
  normalizeLightColor,
  readLightingSettings,
  type LightingSettings,
} from './imageLighting'
import {
  PANORAMA_MODES,
  buildPanoramaPrompt,
  describePanorama,
  getPanoramaViews,
  panoramaModeInfo,
  type PanoramaMode,
  type PanoramaViewCount,
} from './imagePanorama'
import { sourceAspectSize } from './imagePresetSize'
import { modelKey, runImagePreset } from './imagePresetsRun'

import './ImagePresetsDialog.css'

type Tab = 'angle' | 'lighting' | 'panorama'

const TABS: readonly { id: Tab; label: string }[] = [
  { id: 'angle', label: '多角度机位' },
  { id: 'lighting', label: '打光光位' },
  { id: 'panorama', label: '全景' },
]

/** 图片模型：按单价升序（与 store 里 defaultModelFor 同一口径） */
function imageModels(models: readonly ModelDto[]): ModelDto[] {
  return models
    .filter((model) => model.kind === 'image')
    .slice()
    .sort((a, b) => (a.credit_rate - b.credit_rate) || a.id.localeCompare(b.id))
}

/**
 * 读一次钱包快照（付费 / 免费 / 免费通道窗口）。
 *
 * `windowOpen` 必须带上：不带的话 07:00 之前免费额度还没发放也会被算成
 * "半价兜底放行"，报价与判断都会比服务端乐观，点下去只会拿到 402。
 */
function readWallet(): ShotWallet {
  const state = useCanvasStore.getState()
  return {
    credits: state.credits,
    freeCredits: state.freeCredits,
    windowOpen: state.freeWallet?.window_open,
  }
}

/** 滑块一行：中文标签 + 数值 + range */
function RangeField(props: {
  label: string
  value: number
  min: number
  max: number
  step: number
  unit: string
  testId: string
  onChange: (value: number) => void
}) {
  const { label, value, min, max, step, unit, testId, onChange } = props
  return (
    <label className="ip-field">
      <span className="ip-field__label">
        {label}
        <b className="ip-field__value">
          {Math.round(value * 10) / 10}
          {unit}
        </b>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        data-testid={testId}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </label>
  )
}

/**
 * 拍摄参数弹窗：三个 Tab（多角度机位 / 打光光位 / 全景）。
 *
 * 交互原则（lead 的硬要求）：用户只操作**结构化控件**（机位、角度、距离、灯光预设…），
 * 渲染出来的英文提示词只做**只读展示**，便于排查，不提供编辑入口。
 */
export function ImagePresetsDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const requestClose = useCallback(() => {
    if (!submitLock.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })
  const [context] = useState(() => readGridSplitContext(nodeId))
  const [tab, setTab] = useState<Tab>('angle')
  const [angle, setAngle] = useState<MultiAngleSettings>(DEFAULT_MULTI_ANGLE)
  const [lighting, setLighting] = useState<LightingSettings>(DEFAULT_LIGHTING_SETTINGS)
  const [lightingPresetId, setLightingPresetId] = useState<string>('')
  const [smartDesc, setSmartDesc] = useState('')
  const [mode, setMode] = useState<PanoramaMode>('sphere')
  const [count, setCount] = useState<PanoramaViewCount>(1)
  const [yaw, setYaw] = useState(0)
  const [pitch, setPitch] = useState(0)
  const [models, setModels] = useState<ModelDto[]>([])
  const [modelId, setModelId] = useState('')
  const [url, setUrl] = useState<string | undefined>(undefined)
  const [dims, setDims] = useState<{ width: number; height: number } | undefined>(undefined)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  // 提交后实际扣了多少（扣费那一刻就要看见，不能只写进日志）
  const [spend, setSpend] = useState('')
  const [wallet, setWallet] = useState<ShotWallet>(readWallet)
  const cancelledRef = useRef(false)
  // 连点锁：`saving` 是状态，同一批事件里还是旧值，挡不住第二次提交（照抄 PromptPanel 的 ref 锁）
  const submitLock = useRef(false)

  // 模型目录来自 store（不额外发请求）
  useEffect(() => {
    const list = imageModels(useCanvasStore.getState().models)
    setModels(list)
    setModelId((current) => current || (list[0] ? modelKey(list[0]) : ''))
  }, [])

  // 源图预览：只为让用户确认「拍的是哪张图」，同时拿到原图宽高比
  useEffect(() => {
    let cancelled = false
    let objectUrl: string | undefined
    if (!context) {
      setPhase('error')
      setError('画布或这张图的状态已经变了，请重新打开拍摄参数窗口')
      return
    }
    void (async () => {
      try {
        const { blob } = await fetchAssetBlobData(context.source.assetId)
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
        setPhase('ready')
      } catch (err) {
        if (cancelled) return
        setPhase('error')
        setError(err instanceof Error ? err.message : '图片加载失败')
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [context])

  useEffect(() => {
    return () => {
      cancelledRef.current = true
    }
  }, [])

  const lightingPreset = LIGHTING_PRESETS.find((preset) => preset.id === lightingPresetId)

  const prompt = useMemo(() => {
    if (tab === 'angle') return buildMultiAnglePrompt(angle)
    if (tab === 'lighting') {
      return buildLightingPrompt(lighting, { preset: lightingPreset, smartDesc })
    }
    return buildPanoramaPrompt(mode)
  }, [tab, angle, lighting, lightingPreset, smartDesc, mode])

  const size = useMemo(() => {
    if (tab === 'panorama') return panoramaModeInfo(mode).size
    return dims ? sourceAspectSize(dims.width, dims.height) : '1024x1024'
  }, [tab, mode, dims])

  const summary = useMemo(() => {
    if (tab === 'angle') return describeMultiAngle(angle)
    if (tab === 'lighting') return describeLighting(lighting, lightingPreset)
    return describePanorama(mode, count)
  }, [tab, angle, lighting, lightingPreset, mode, count])

  const title = useMemo(() => {
    const base = context?.source.title ?? '图片'
    if (tab === 'angle') return `${base} · 多角度`
    if (tab === 'lighting') return `${base} · 打光`
    return `${base} · 全景`
  }, [context, tab])

  const views = useMemo(() => getPanoramaViews(mode, count, yaw, pitch), [mode, count, yaw, pitch])

  const selectedModel = useMemo(
    () => models.find((model) => modelKey(model) === modelId) ?? null,
    [models, modelId],
  )

  // 点下去之前先把「这一步大概花多少」算出来（单价 / 通道 / 合计 / 兜底提醒）
  const estimate = useMemo(
    () => estimateImageShot(selectedModel, wallet, IMAGE_SHOT_COUNT),
    [selectedModel, wallet],
  )

  const applyAnglePreset = (next: { azimuth: number; elevation: number }) => {
    setAngle(readMultiAngleSettings({ ...angle, azimuth: next.azimuth, elevation: next.elevation }))
  }

  const applyLightingPreset = (presetId: string) => {
    const preset = LIGHTING_PRESETS.find((item) => item.id === presetId)
    if (!preset) {
      setLightingPresetId('')
      return
    }
    setLightingPresetId(preset.id)
    setLighting(readLightingSettings(preset.settings))
  }

  const run = async () => {
    // ref 锁先拦一道：同一批事件里连点，`saving` 还没重新渲染，光靠它挡不住
    if (submitLock.current) return
    if (!modelId) {
      setNotice('没有可用的图片模型，先刷新页面再试')
      return
    }
    submitLock.current = true
    setSaving(true)
    setNotice('')
    setSpend('')
    try {
      const result = await runImagePreset(
        { nodeId, title, prompt, modelId, size },
        { isCancelled: () => cancelledRef.current },
      )
      if (result.billing) setSpend(result.billing.text)
      if (result.status === 'succeeded') {
        if (isDialogFocusCurrent(dialogFocus.ref)) onClose()
        return
      }
      setNotice(result.message)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '生成失败')
    } finally {
      submitLock.current = false
      setSaving(false)
      // 扣过费之后余额变了，报价块要跟着刷新
      setWallet(readWallet())
    }
  }

  return createPortal(
    <div {...dialogFocus} className="ip-overlay" role="dialog" aria-modal="true" aria-label="拍摄参数">
      <div className="ip-dialog">
        <h2 className="ip-title">拍摄参数</h2>
        <p className="ip-hint">
          拿这张图当参考，重新拍一张。原图不动，结果会存成新的图片节点；下面选的参数会翻成一段英文提示词。
        </p>

        <div className="ip-tabs" role="tablist" aria-label="拍摄参数类型">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={`ip-tab${tab === item.id ? ' is-active' : ''}`}
              data-testid={`image-presets-tab-${item.id}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        {phase === 'loading' && <div className="ip-state">正在加载图片…</div>}
        {phase === 'error' && <div className="ip-error">{error}</div>}

        {phase === 'ready' && url && (
          <div className="ip-preview">
            <img
              className="ip-preview__img"
              src={url}
              alt="原图预览"
              draggable={false}
              onLoad={(event) => {
                const img = event.currentTarget
                setDims({ width: img.naturalWidth, height: img.naturalHeight })
              }}
            />
            <span className="ip-preview__meta">{size}</span>
          </div>
        )}

        {tab === 'angle' && (
          <section className="ip-panel" aria-label="多角度机位">
            <div className="ip-chips" role="group" aria-label="机位预设">
              {MULTI_ANGLE_PRESETS.map((preset) => {
                const active = preset.azimuth === angle.azimuth && preset.elevation === angle.elevation
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`ip-chip${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    data-testid={`image-presets-angle-${preset.id}`}
                    onClick={() => applyAnglePreset(preset)}
                  >
                    {preset.label}
                  </button>
                )
              })}
            </div>
            <RangeField
              label="水平方位角（负=画面左侧，正=右侧）"
              value={angle.azimuth}
              min={-180}
              max={180}
              step={5}
              unit="°"
              testId="image-presets-azimuth"
              onChange={(value) => setAngle(readMultiAngleSettings({ ...angle, azimuth: value }))}
            />
            <RangeField
              label="垂直仰角（正=俯拍，负=仰拍）"
              value={angle.elevation}
              min={-80}
              max={80}
              step={5}
              unit="°"
              testId="image-presets-elevation"
              onChange={(value) => setAngle(readMultiAngleSettings({ ...angle, elevation: value }))}
            />
            <RangeField
              label="相机距离（决定景别）"
              value={angle.distance}
              min={2}
              max={10}
              step={0.1}
              unit=""
              testId="image-presets-distance"
              onChange={(value) => setAngle(readMultiAngleSettings({ ...angle, distance: value }))}
            />
            <div className="ip-row">
              <span className="ip-field__label">镜头焦距？</span>
              <div className="ip-chips" role="group" aria-label="焦距">
                {(Object.keys(LENS_LABEL) as MultiAngleLens[]).map((lens) => (
                  <button
                    key={lens}
                    type="button"
                    className={`ip-chip${angle.lens === lens ? ' is-active' : ''}`}
                    aria-pressed={angle.lens === lens}
                    data-testid={`image-presets-lens-${lens}`}
                    onClick={() => setAngle(readMultiAngleSettings({ ...angle, lens }))}
                  >
                    {LENS_LABEL[lens]}
                  </button>
                ))}
              </div>
            </div>
            <p className="ip-note">
              景别：{getMultiAngleShot(angle.distance).zh}
              （距离 ≤3.5 近景、≥7 远景，其余中景）
            </p>
          </section>
        )}

        {tab === 'lighting' && (
          <section className="ip-panel" aria-label="打光光位">
            <div className="ip-chips" role="group" aria-label="灯光预设">
              {LIGHTING_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`ip-chip${lightingPresetId === preset.id ? ' is-active' : ''}`}
                  aria-pressed={lightingPresetId === preset.id}
                  title={preset.hint}
                  data-testid={`image-presets-light-${preset.id}`}
                  onClick={() => applyLightingPreset(preset.id)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <RangeField
              label="主光方位角"
              value={lighting.azimuth}
              min={-180}
              max={180}
              step={5}
              unit="°"
              testId="image-presets-key-azimuth"
              onChange={(value) => setLighting(readLightingSettings({ ...lighting, azimuth: value }))}
            />
            <RangeField
              label="主光仰角（正=从上方打）"
              value={lighting.elevation}
              min={-90}
              max={90}
              step={5}
              unit="°"
              testId="image-presets-key-elevation"
              onChange={(value) => setLighting(readLightingSettings({ ...lighting, elevation: value }))}
            />
            <RangeField
              label="主光强度"
              value={lighting.brightness}
              min={0}
              max={100}
              step={5}
              unit="%"
              testId="image-presets-key-brightness"
              onChange={(value) => setLighting(readLightingSettings({ ...lighting, brightness: value }))}
            />
            <label className="ip-field">
              <span className="ip-field__label">主光什么色温？</span>
              <input
                type="color"
                value={lighting.lightColor}
                data-testid="image-presets-key-color"
                onChange={(event) =>
                  setLighting(readLightingSettings({ ...lighting, lightColor: normalizeLightColor(event.target.value) }))
                }
              />
            </label>
            <label className="ip-check">
              <input
                type="checkbox"
                checked={lighting.rimLight}
                data-testid="image-presets-rim-toggle"
                onChange={(event) =>
                  setLighting(readLightingSettings({ ...lighting, rimLight: event.target.checked }))
                }
              />
              <span>加轮廓光（勾边）</span>
            </label>
            {lighting.rimLight && (
              <>
                <RangeField
                  label="轮廓光方位角"
                  value={lighting.rimAzimuth}
                  min={-180}
                  max={180}
                  step={5}
                  unit="°"
                  testId="image-presets-rim-azimuth"
                  onChange={(value) => setLighting(readLightingSettings({ ...lighting, rimAzimuth: value }))}
                />
                <RangeField
                  label="轮廓光仰角"
                  value={lighting.rimElevation}
                  min={-90}
                  max={90}
                  step={5}
                  unit="°"
                  testId="image-presets-rim-elevation"
                  onChange={(value) => setLighting(readLightingSettings({ ...lighting, rimElevation: value }))}
                />
                <RangeField
                  label="轮廓光强度"
                  value={lighting.rimBrightness}
                  min={0}
                  max={100}
                  step={5}
                  unit="%"
                  testId="image-presets-rim-brightness"
                  onChange={(value) => setLighting(readLightingSettings({ ...lighting, rimBrightness: value }))}
                />
              </>
            )}
            <label className="ip-field">
              <span className="ip-field__label">还有想补充的吗？<i>可选，会拼进提示词</i></span>
              <input
                type="text"
                value={smartDesc}
                placeholder="例如：保留窗边的逆光轮廓"
                data-testid="image-presets-smart-desc"
                onChange={(event) => setSmartDesc(event.target.value)}
              />
            </label>
          </section>
        )}

        {tab === 'panorama' && (
          <section className="ip-panel" aria-label="全景">
            <div className="ip-chips" role="group" aria-label="全景模式">
              {PANORAMA_MODES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`ip-chip${mode === item.id ? ' is-active' : ''}`}
                  aria-pressed={mode === item.id}
                  title={item.hint}
                  data-testid={`image-presets-mode-${item.id}`}
                  onClick={() => setMode(item.id)}
                >
                  {item.label}（{item.ratio}）
                </button>
              ))}
            </div>
            <div className="ip-row">
              <span className="ip-field__label">覆盖几个视角？</span>
              <div className="ip-chips" role="group" aria-label="视角数量">
                {([1, 4, 12] as PanoramaViewCount[]).map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={`ip-chip${count === value ? ' is-active' : ''}`}
                    aria-pressed={count === value}
                    data-testid={`image-presets-count-${value}`}
                    onClick={() => setCount(value)}
                  >
                    {value} 个
                  </button>
                ))}
              </div>
            </div>
            <RangeField
              label="起始水平角"
              value={yaw}
              min={0}
              max={355}
              step={5}
              unit="°"
              testId="image-presets-yaw"
              onChange={setYaw}
            />
            <RangeField
              label="起始俯仰角"
              value={pitch}
              min={-85}
              max={85}
              step={5}
              unit="°"
              testId="image-presets-pitch"
              onChange={setPitch}
            />
            <p className="ip-note">
              本张覆盖：{views.map((view) => view.label).join('、')}（一次生成一张，多视角请逐个出图）
            </p>
          </section>
        )}

        <div className="ip-summary" data-testid="image-presets-summary">
          {summary}
        </div>

        <label className="ip-field">
          <span className="ip-field__label">用哪个模型？</span>
          <select
            value={modelId}
            data-testid="image-presets-model"
            onChange={(event) => setModelId(event.target.value)}
          >
            {models.length === 0 && <option value="">（没有可用的图片模型）</option>}
            {models.map((model) => (
              <option key={modelKey(model)} value={modelKey(model)}>
                {`${model.display_name || model.id} · ${modelCreditLabel(model)}`}
              </option>
            ))}
          </select>
        </label>

        <ImageShotPrice estimate={estimate} testIdPrefix="image-presets" />

        <details className="ip-readonly">
          <summary>查看生成的英文提示词（只读）</summary>
          <pre className="ip-prompt" data-testid="image-presets-prompt">
            {prompt}
          </pre>
        </details>

        {notice && (
          <div className="ip-notice" role="alert" data-testid="image-presets-notice">
            {notice}
          </div>
        )}

        {spend && (
          <div className="ip-notice" role="status" data-testid="image-presets-spend">
            {spend}
          </div>
        )}

        <div className="ip-actions">
          <button type="button" className="ip-btn ip-btn--quiet" onClick={requestClose} disabled={saving}>
            取消
          </button>
          <button
            type="button"
            className="ip-btn ip-btn--primary"
            onClick={() => void run()}
            disabled={saving || phase !== 'ready' || Boolean(estimate?.blockedMessage)}
            data-testid="image-presets-confirm"
          >
            {saving ? '生成中…' : '生成'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
