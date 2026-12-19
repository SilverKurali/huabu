/**
 * 手写的 vanilla 控件层，承载主视区、属性标签页和固定动作区。
 *
 * 只做三件事：把文档里的机位/人偶/画幅映射成能拖的控件，把用户操作回报给 main.ts，
 * 把外面的状态回灌到控件上（`sync`）。不持有文档、不发请求、不碰 three。
 */
import type { CreativeShotPreset } from './scene.js'
import { KEY_LIGHT_AZIMUTH_RANGE, KEY_LIGHT_ELEVATION_RANGE } from './lighting.js'
import { MOTION_PRESETS } from './motion.js'
import { matchPosePreset, POSE_PRESETS } from './pose.js'
import {
  SHOT_ASPECTS,
  type Director3DSceneDoc,
  type LightCfg,
  type Shot,
  type ShotAspect,
  type SubjectKind,
} from './types.js'

export interface Director3DUIHandlers {
  onShot(patch: Partial<Shot>): void
  /** 切到某个机位（只改页内「当前机位」，不动文档）。 */
  onShotSelect(shotId: string): void
  /** 追加一个机位。 */
  onAddShot(): void
  /** 换姿势预设。 */
  onPose(presetId: string): void
  /** 显式选择静态银发少女或关节示意人偶。 */
  onSubjectKind(kind: SubjectKind): void
  onModelFiles(files: File[]): void
  onShotPreset(preset: CreativeShotPreset): void
  onGuide(): void
  /** 选运镜预设；空字符串表示回到静态机位。 */
  onMotion(presetId: string): void
  onKeyLight(patch: Partial<LightCfg>): void
  /** 轮廓光比主光多一个开关（enabled），所以单独放行这个字段。 */
  onRimLight(patch: Partial<LightCfg> & { enabled?: boolean }): void
  onAmbient(intensity: number): void
  onMove(x: number, z: number): void
  onYaw(deg: number): void
  onAspect(aspect: ShotAspect): void
  /** 导出当前机位。 */
  onExport(): void
  /** 把所有机位逐张导出并回传。 */
  onExportAll(): void
  /** 导出当前机位的运镜三帧（t=0 / 中段 / 末帧）。 */
  onExportMotion(): void
  onRefFiles(files: File[]): void
  /** 撤销上一步（页内场景撤销栈，不碰画布历史）。 */
  onUndo(): void
  onRedo(): void
  /** 清空场景（回到默认布置，并清掉本机存档）。 */
  onClearScene(): void
  /** 一次操作结束（滑块松手等）：撤销栈在这里落一条，拖动过程中不落。 */
  onCommit(): void
}

export interface Director3DUI {
  /** 把文档回灌到控件（拖动相机后同步滑块位置）。`activeShotId` 决定「机位」那组滑块显示谁。 */
  sync(doc: Director3DSceneDoc, activeShotId?: string): void
  /** 状态行文案。 */
  setStatus(text: string): void
  /** 预览实际使用的渲染后端，与操作状态分开显示。 */
  setBackend?(text: string, level?: 'ok' | 'warn' | 'error'): void
  /** 撤销/重做按钮的可用状态。 */
  setHistory(canUndo: boolean, canRedo: boolean): void
  /**
   * 本机存档那一行。必须让用户一眼看出「存哪、什么时候会没」，
   * 不能只写"已自动保存"让人以为跟着画布走。
   */
  setSave(text: string, level?: 'ok' | 'warn' | 'error'): void
  /** 模型导入、恢复和持久化状态。 */
  setModelStatus?(text: string, level?: 'ok' | 'warn' | 'error' | 'info'): void
  /** 导出中禁用按钮。 */
  setBusy(busy: boolean): void
  /** 刷新参考图缩略图。 */
  setRefs(names: readonly string[], urls: readonly string[], onRemove: (index: number) => void): void
  /** 预览画布（main.ts 拿它建 WebGLRenderer）。 */
  canvas: HTMLCanvasElement
  /** 画布外框（算预览尺寸用）。 */
  frame: HTMLElement
  destroy(): void
}

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

let nextControlId = 0

function uniqueId(prefix: string): string {
  nextControlId += 1
  return `d3d-${prefix}-${nextControlId}`
}

function section(parent: HTMLElement, title: string): HTMLElement {
  const box = make('section', 'd3d-section')
  box.append(make('h2', 'd3d-section-title', title))
  parent.append(box)
  return box
}

interface SliderOptions {
  min: number
  max: number
  step: number
  value: number
  format?: (value: number) => string
}

function slider(
  parent: HTMLElement,
  label: string,
  options: SliderOptions,
  onInput: (value: number) => void,
  onCommit?: () => void,
): { input: HTMLInputElement; sync: (value: number) => void } {
  const wrap = make('div', 'd3d-field')
  const head = make('span', 'd3d-field-head')
  const name = make('label', 'd3d-field-name', label)
  const format = options.format ?? String
  const readout = make('span', 'd3d-field-value', format(options.value))
  head.append(name, readout)
  const input = make('input', 'd3d-slider')
  input.id = uniqueId('range')
  name.htmlFor = input.id
  input.type = 'range'
  input.min = String(options.min)
  input.max = String(options.max)
  input.step = String(options.step)
  input.value = String(options.value)
  const sync = (value: number): void => {
    const formatted = format(value)
    input.value = String(value)
    readout.textContent = formatted
    input.setAttribute('aria-valuetext', formatted)
  }
  sync(options.value)
  // 拖动过程只改文档不入栈；松手（change）才落一条撤销点，否则一拖几十条历史
  if (onCommit) input.addEventListener('change', () => onCommit())
  input.addEventListener('input', () => {
    const value = Number(input.value)
    sync(value)
    onInput(value)
  })
  wrap.append(head, input)
  parent.append(wrap)
  return { input, sync }
}

export function createUI(root: HTMLElement, handlers: Director3DUIHandlers): Director3DUI {
  /** 滑块统一带上「松手提交一次撤销点」的行为。 */
  const rangeSlider = (
    parent: HTMLElement,
    label: string,
    options: SliderOptions,
    onInput: (value: number) => void,
  ) => slider(parent, label, options, onInput, handlers.onCommit)

  root.textContent = ''
  const shell = make('div', 'd3d-root')
  const shotNav = make('nav', 'd3d-shot-nav')
  shotNav.setAttribute('aria-label', '镜头列表')
  shotNav.append(make('h2', 'd3d-panel-title', '镜头'))
  const shotList = make('ol', 'd3d-shot-list')
  shotList.setAttribute('role', 'list')
  shotNav.append(shotList)
  const previousShot = make('button', 'd3d-secondary', '上一镜')
  previousShot.type = 'button'
  const nextShot = make('button', 'd3d-secondary', '下一镜')
  nextShot.type = 'button'
  const shotNavActions = make('div', 'd3d-shot-nav-actions')
  shotNavActions.append(previousShot, nextShot)
  shotNav.append(shotNavActions)
  const addShotNavButton = make('button', 'd3d-secondary', '新镜头')
  addShotNavButton.type = 'button'
  addShotNavButton.addEventListener('click', () => handlers.onAddShot())
  shotNav.append(addShotNavButton)

  const stage = make('main', 'd3d-stage')
  const panel = make('aside', 'd3d-panel')
  panel.setAttribute('aria-label', '镜头创作')
  shell.append(shotNav, stage, panel)
  root.append(shell)

  const stageHeader = make('header', 'd3d-stage-header')
  const stageHeading = make('div', 'd3d-stage-heading')
  stageHeading.append(
    make('h1', 'd3d-title', '3D 导演台'),
    make('p', 'd3d-hint', '完成这一镜：选内容、构图、检查运镜，再导出参考帧。'),
  )
  const guideButton = make('button', 'd3d-secondary d3d-guide-open', '使用教程')
  guideButton.type = 'button'
  guideButton.addEventListener('click', () => handlers.onGuide())
  stageHeader.append(stageHeading, guideButton)
  stage.append(stageHeader)

  panel.append(make('h2', 'd3d-panel-title', '镜头创作'))
  const creationBox = section(panel, '剧情与构图')
  function creativeSelect(
    labelText: string,
    values: readonly (readonly [CreativeShotPreset, string])[],
  ): HTMLSelectElement {
    const row = make('label', 'd3d-field')
    row.append(make('span', 'd3d-field-name', labelText))
    const select = make('select', 'd3d-select')
    for (const [value, label] of values) {
      const option = make('option', undefined, label)
      option.value = value
      select.append(option)
    }
    select.addEventListener('change', () => handlers.onShotPreset(select.value as CreativeShotPreset))
    row.append(select)
    creationBox.append(row)
    return select
  }

  function promptField(labelText: string, hint: string, onChange: (value: string) => void) {
    const label = make('label', 'd3d-field-name', labelText)
    const textarea = make('textarea', 'd3d-textarea')
    textarea.id = uniqueId('prompt')
    textarea.rows = 3
    label.htmlFor = textarea.id
    const description = make('p', 'd3d-refs-empty', hint)
    description.id = uniqueId('prompt-hint')
    textarea.setAttribute('aria-describedby', description.id)
    textarea.addEventListener('change', () => onChange(textarea.value))
    creationBox.append(label, description, textarea)
    return textarea
  }

  const intentInput = promptField('剧情意图', '这一镜要表达的动作、情绪和画面重点。', (value) => {
    handlers.onShot({ intent: value })
  })
  const videoPromptInput = promptField('视频提示词', '保留分镜视频节点上下文；编辑只修改当前镜头文档。', (value) => {
    handlers.onShot({ videoPrompt: value })
  })
  const referenceIdentity = make('ul', 'd3d-reference-identity')
  creationBox.append(make('h3', 'd3d-section-subtitle', '参考身份'), referenceIdentity)
  const shotSizeSelect = creativeSelect('景别', [['close', '近景'], ['medium', '中景'], ['wide', '全景']])
  const viewSelect = creativeSelect('视角', [['front', '正面'], ['side', '侧面'], ['back', '背面']])
  const pitchSelect = creativeSelect('俯仰', [['level', '平视'], ['high', '俯视']])
  const motionStyleSelect = creativeSelect('运镜方式', [['fixed', '固定'], ['push', '推近'], ['orbit', '环绕']])

  const modelBox = section(panel, '角色 / 模型')
  const advanced = make('details', 'd3d-advanced')
  advanced.append(make('summary', undefined, '高级 / 诊断'))
  const advancedBody = make('div', 'd3d-advanced-body')
  advanced.append(advancedBody)
  panel.append(advanced)

  const tabList = make('div', 'd3d-tabs')
  tabList.setAttribute('role', 'tablist')
  tabList.setAttribute('aria-label', '场景属性')
  advancedBody.append(tabList)
  const panelBody = make('div', 'd3d-panels')
  advancedBody.append(panelBody)

  const editorId = uniqueId('editor')
  const tabSpecs = [
    ['shot', '机位'],
    ['subject', '人物'],
    ['light', '灯光'],
    ['reference', '参考'],
  ] as const
  const tabButtons = tabSpecs.map(([id, label], index) => {
    const tab = make('button', 'd3d-tab', label)
    tab.type = 'button'
    tab.id = `${editorId}-tab-${id}`
    tab.setAttribute('role', 'tab')
    tab.setAttribute('aria-controls', `${editorId}-panel-${id}`)
    tab.setAttribute('aria-selected', String(index === 0))
    tab.tabIndex = index === 0 ? 0 : -1
    tabList.append(tab)
    return tab
  })
  const tabPanels = tabSpecs.map(([id], index) => {
    const tabPanel = make('div', 'd3d-tabpanel')
    tabPanel.id = `${editorId}-panel-${id}`
    tabPanel.setAttribute('role', 'tabpanel')
    tabPanel.setAttribute('aria-labelledby', `${editorId}-tab-${id}`)
    tabPanel.hidden = index !== 0
    panelBody.append(tabPanel)
    return tabPanel
  })
  const selectTab = (index: number, moveFocus = false): void => {
    tabButtons.forEach((tab, tabIndex) => {
      const selected = tabIndex === index
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
      tabPanels[tabIndex]!.hidden = !selected
    })
    if (moveFocus) tabButtons[index]!.focus()
  }
  tabButtons.forEach((tab, index) => {
    tab.addEventListener('click', () => selectTab(index))
  })
  tabList.addEventListener('keydown', (eventObject) => {
    const current = tabButtons.findIndex((tab) => tab === eventObject.target)
    if (current < 0) return
    let next = current
    if (eventObject.key === 'ArrowRight' || eventObject.key === 'ArrowDown') {
      next = (current + 1) % tabButtons.length
    } else if (eventObject.key === 'ArrowLeft' || eventObject.key === 'ArrowUp') {
      next = (current - 1 + tabButtons.length) % tabButtons.length
    } else if (eventObject.key === 'Home') {
      next = 0
    } else if (eventObject.key === 'End') {
      next = tabButtons.length - 1
    } else {
      return
    }
    eventObject.preventDefault()
    selectTab(next, true)
  })

  const shotBox = section(tabPanels[0]!, '机位')
  const azimuth = rangeSlider(
    shotBox,
    '方位角',
    { min: -180, max: 180, step: 1, value: 0, format: (v) => `${Math.round(v)}°` },
    (value) => handlers.onShot({ azimuthDeg: value }),
  )
  const elevation = rangeSlider(
    shotBox,
    '仰角（正=俯视）',
    { min: -80, max: 80, step: 1, value: 6, format: (v) => `${Math.round(v)}°` },
    (value) => handlers.onShot({ elevationDeg: value }),
  )
  const distance = rangeSlider(
    shotBox,
    '距离',
    { min: 1, max: 20, step: 0.1, value: 5, format: (v) => `${v.toFixed(1)} m` },
    (value) => handlers.onShot({ distance: value }),
  )
  const height = rangeSlider(
    shotBox,
    '机位高度',
    { min: 0.2, max: 4, step: 0.05, value: 1.4, format: (v) => `${v.toFixed(2)} m` },
    (value) => handlers.onShot({ height: value }),
  )
  const fov = rangeSlider(
    shotBox,
    '镜头',
    { min: 18, max: 90, step: 1, value: 50, format: (v) => `${Math.round(v)}mm≈${Math.round(v)}°` },
    (value) => handlers.onShot({ fovDeg: value }),
  )

  const aspectRow = make('label', 'd3d-field')
  aspectRow.append(make('span', 'd3d-field-name', '画幅'))
  const aspectSelect = make('select', 'd3d-select')
  for (const aspect of SHOT_ASPECTS) {
    const option = make('option', undefined, aspect)
    option.value = aspect
    aspectSelect.append(option)
  }
  aspectSelect.addEventListener('change', () => {
    handlers.onAspect(aspectSelect.value as ShotAspect)
  })
  aspectRow.append(aspectSelect)
  shotBox.append(aspectRow)

  const switchRow = make('label', 'd3d-field')
  switchRow.append(make('span', 'd3d-field-name', '当前机位'))
  const shotSelect = make('select', 'd3d-select')
  shotSelect.addEventListener('change', () => handlers.onShotSelect(shotSelect.value))
  const stepShot = (direction: number): void => {
    const ids = Array.from(shotSelect.options).map((option) => option.value)
    const index = ids.indexOf(shotSelect.value)
    const next = ids[index + direction]
    if (next) handlers.onShotSelect(next)
  }
  previousShot.addEventListener('click', () => stepShot(-1))
  nextShot.addEventListener('click', () => stepShot(1))
  switchRow.append(shotSelect)
  shotBox.append(switchRow)

  const addShotButton = make('button', 'd3d-secondary', '加一个机位')
  addShotButton.type = 'button'
  addShotButton.addEventListener('click', () => handlers.onAddShot())
  shotBox.append(addShotButton)

  const motionRow = make('label', 'd3d-field')
  motionRow.append(make('span', 'd3d-field-name', '运镜'))
  const motionSelect = make('select', 'd3d-select')
  const stillOption = make('option', undefined, '不运镜（静态机位）')
  stillOption.value = ''
  motionSelect.append(stillOption)
  for (const preset of MOTION_PRESETS) {
    const option = make('option', undefined, preset.label)
    option.value = preset.id
    motionSelect.append(option)
  }
  motionSelect.addEventListener('change', () => handlers.onMotion(motionSelect.value))
  motionRow.append(motionSelect)
  const motionHint = make('p', 'd3d-refs-empty', '选一个运镜会从当前机位生成关键帧；导出三帧看一眼会不会出画。')
  shotBox.append(motionRow, motionHint)

  const subjectBox = section(tabPanels[1]!, '人物')
  const subjectKindRow = make('label', 'd3d-field')
  subjectKindRow.append(make('span', 'd3d-field-name', '人物模型'))
  const subjectKindSelect = make('select', 'd3d-select')
  for (const [value, label] of [
    ['silverHairedGirl', '银发少女（静态 GLB）'],
    ['mannequin', '关节示意人偶'],
  ] as const) {
    const option = make('option', undefined, label)
    option.value = value
    subjectKindSelect.append(option)
  }
  subjectKindSelect.addEventListener('change', () => {
    handlers.onSubjectKind(subjectKindSelect.value as SubjectKind)
  })
  subjectKindRow.append(subjectKindSelect)
  modelBox.append(subjectKindRow)

  const posX = rangeSlider(
    subjectBox,
    '左右位置 X',
    { min: -6, max: 6, step: 0.05, value: 0, format: (v) => `${v.toFixed(2)} m` },
    () => handlers.onMove(Number(posX.input.value), Number(posZ.input.value)),
  )
  const posZ = rangeSlider(
    subjectBox,
    '前后位置 Z',
    { min: -6, max: 6, step: 0.05, value: 0, format: (v) => `${v.toFixed(2)} m` },
    () => handlers.onMove(Number(posX.input.value), Number(posZ.input.value)),
  )
  const yaw = rangeSlider(
    modelBox,
    '整体朝向',
    { min: -180, max: 180, step: 1, value: 0, format: (v) => `${Math.round(v)}°` },
    (value) => handlers.onYaw(value),
  )

  const modelFormatHint = make('p', 'd3d-refs-empty', '一个主模型 + 可选 sidecar：GLB/GLTF/OBJ+MTL/FBX/STL/PLY/DAE；可同时选择 bin、MTL 和常见贴图。')
  modelFormatHint.id = uniqueId('model-format')
  const modelFileLabel = make('label', 'd3d-field-name', '导入模型文件')
  const modelFileInput = make('input', 'd3d-file')
  modelFileInput.id = uniqueId('model-files')
  modelFileLabel.htmlFor = modelFileInput.id
  modelFileInput.type = 'file'
  modelFileInput.multiple = true
  // 与 modelImport 的 sidecar 白名单逐项一致（studio.test.tsx 钉住两者不漂移）。
  // 不写 image/*：它会让 svg/avif/heic 出现在选择框里，而它们不在白名单内，选了就整批被拒。
  modelFileInput.accept = '.glb,.gltf,.bin,.obj,.mtl,.fbx,.stl,.ply,.dae,.png,.jpg,.jpeg,.webp,.gif,.bmp,.tga'
  modelFileInput.setAttribute('aria-describedby', modelFormatHint.id)
  modelFileInput.addEventListener('change', () => {
    const files = modelFileInput.files ? Array.from(modelFileInput.files) : []
    if (files.length > 0) handlers.onModelFiles(files)
    modelFileInput.value = ''
  })
  const modelStatus = make('p', 'd3d-model-status')
  modelStatus.setAttribute('role', 'status')
  modelStatus.setAttribute('aria-live', 'polite')
  modelStatus.setAttribute('aria-atomic', 'true')
  modelBox.append(modelFormatHint, modelFileLabel, modelFileInput, modelStatus)

  const poseRow = make('label', 'd3d-field')
  poseRow.append(make('span', 'd3d-field-name', '姿势'))
  const poseSelect = make('select', 'd3d-select')
  const customOption = make('option', undefined, '自定义（拖关节）')
  customOption.value = ''
  poseSelect.append(customOption)
  for (const preset of POSE_PRESETS) {
    const option = make('option', undefined, preset.label)
    option.value = preset.id
    poseSelect.append(option)
  }
  const poseHint = make('p', 'd3d-refs-empty', '拖画面里的人偶关节也能改姿势（拖空白处仍是转机位）。')
  poseHint.id = uniqueId('pose-hint')
  poseSelect.setAttribute('aria-describedby', poseHint.id)
  poseSelect.addEventListener('change', () => handlers.onPose(poseSelect.value))
  poseRow.append(poseSelect)
  subjectBox.append(poseRow, poseHint)

  const lightBox = section(tabPanels[2]!, '灯光')
  const keyAzimuth = rangeSlider(
    lightBox,
    '主光方位角',
    {
      min: KEY_LIGHT_AZIMUTH_RANGE[0],
      max: KEY_LIGHT_AZIMUTH_RANGE[1],
      step: 1,
      value: -35,
      format: (v) => `${Math.round(v)}°`,
    },
    (value) => handlers.onKeyLight({ azimuthDeg: value }),
  )
  const keyElevation = rangeSlider(
    lightBox,
    '主光仰角',
    {
      min: KEY_LIGHT_ELEVATION_RANGE[0],
      max: KEY_LIGHT_ELEVATION_RANGE[1],
      step: 1,
      value: 45,
      format: (v) => `${Math.round(v)}°`,
    },
    (value) => handlers.onKeyLight({ elevationDeg: value }),
  )
  const keyIntensity = rangeSlider(
    lightBox,
    '主光强度',
    { min: 0, max: 5, step: 0.05, value: 2.2, format: (v) => v.toFixed(2) },
    (value) => handlers.onKeyLight({ intensity: value }),
  )
  const rimAzimuth = rangeSlider(
    lightBox,
    '轮廓光方位角',
    {
      min: KEY_LIGHT_AZIMUTH_RANGE[0],
      max: KEY_LIGHT_AZIMUTH_RANGE[1],
      step: 1,
      value: 150,
      format: (v) => `${Math.round(v)}°`,
    },
    (value) => handlers.onRimLight({ azimuthDeg: value }),
  )
  const rimElevation = rangeSlider(
    lightBox,
    '轮廓光仰角',
    {
      min: KEY_LIGHT_ELEVATION_RANGE[0],
      max: KEY_LIGHT_ELEVATION_RANGE[1],
      step: 1,
      value: 30,
      format: (v) => `${Math.round(v)}°`,
    },
    (value) => handlers.onRimLight({ elevationDeg: value }),
  )
  const rimRow = make('label', 'd3d-field d3d-check')
  const rimEnabled = make('input')
  rimEnabled.type = 'checkbox'
  rimEnabled.addEventListener('change', () => handlers.onRimLight({ enabled: rimEnabled.checked }))
  rimRow.append(rimEnabled, make('span', 'd3d-field-name', '开启轮廓光'))
  lightBox.append(rimRow)
  const ambient = rangeSlider(
    lightBox,
    '环境光强度',
    { min: 0, max: 2, step: 0.05, value: 0.55, format: (v) => v.toFixed(2) },
    (value) => handlers.onAmbient(value),
  )

  const refBox = section(tabPanels[3]!, '参考图')
  const refList = make('div', 'd3d-refs')
  refBox.append(refList)
  const pick = make('input', 'd3d-file')
  pick.type = 'file'
  pick.accept = 'image/*'
  pick.multiple = true
  pick.addEventListener('change', () => {
    const files = pick.files ? Array.from(pick.files) : []
    if (files.length) handlers.onRefFiles(files)
    pick.value = ''
  })
  const pickLabel = make('label', 'd3d-field')
  pickLabel.append(make('span', 'd3d-field-name', '添加参考图'), pick)
  refBox.append(pickLabel)

  // 页内撤销/重做与清空：场景不进画布历史，所以这里必须自己给一套
  const editDock = make('div', 'd3d-edit-dock')
  const historyActions = make('div', 'd3d-actions d3d-edits')
  const undoButton = make('button', 'd3d-secondary', '撤销')
  undoButton.type = 'button'
  undoButton.disabled = true
  undoButton.title = '撤销上一步场景编辑（Ctrl/Cmd+Z）'
  undoButton.addEventListener('click', () => handlers.onUndo())
  const redoButton = make('button', 'd3d-secondary', '重做')
  redoButton.type = 'button'
  redoButton.disabled = true
  redoButton.title = '重做下一步场景编辑（Ctrl/Cmd+Shift+Z 或 Ctrl+Y）'
  redoButton.addEventListener('click', () => handlers.onRedo())
  historyActions.append(undoButton, redoButton)
  editDock.append(historyActions)

  let exporting = false
  let canUndoNow = false
  let canRedoNow = false
  // 导出中禁掉撤销/清空：RPC 回来时文档已经不是导出那一刻的样子，容易导出个半成品
  const syncEditButtons = (): void => {
    undoButton.disabled = exporting || !canUndoNow
    redoButton.disabled = exporting || !canRedoNow
    clearButton.disabled = exporting
  }

  const saveLine = make('p', 'd3d-save', '')
  editDock.append(saveLine)
  const clearButton = make('button', 'd3d-danger', '清空场景')
  clearButton.type = 'button'
  clearButton.title = '危险操作：恢复默认布置并重置本机副本；可用撤销找回当前场景'
  clearButton.addEventListener('click', () => handlers.onClearScene())
  editDock.append(clearButton)
  panel.append(editDock)

  const actions = make('footer', 'd3d-actions d3d-export-bar')
  const exportButton = make('button', 'd3d-primary', '导出 PNG 回传画布')
  exportButton.type = 'button'
  exportButton.title = '导出当前机位 PNG，并作为新素材回存到画布'
  exportButton.addEventListener('click', () => handlers.onExport())
  actions.append(exportButton)
  const exportAllButton = make('button', 'd3d-secondary', '全部回传（1 张）')
  exportAllButton.type = 'button'
  exportAllButton.title = '逐个导出所有机位，并全部作为新素材回存到画布'
  exportAllButton.addEventListener('click', () => handlers.onExportAll())
  actions.append(exportAllButton)
  const exportMotionButton = make('button', 'd3d-secondary', '导出运镜三帧')
  exportMotionButton.type = 'button'
  exportMotionButton.disabled = true
  exportMotionButton.title = '导出当前运镜的起点、中段和末帧；静态机位需先选择运镜'
  exportMotionButton.addEventListener('click', () => handlers.onExportMotion())
  actions.append(exportMotionButton)

  const frame = make('div', 'd3d-frame')
  const canvas = make('canvas', 'd3d-canvas')
  canvas.setAttribute('aria-label', '3D 场景预览；拖动旋转机位，滚轮调整距离')
  frame.append(canvas)
  const viewportFooter = make('div', 'd3d-viewport-footer')
  const status = make('div', 'd3d-status', '准备就绪')
  const backend = make('div', 'd3d-backend', '检测中')
  backend.setAttribute('role', 'status')
  backend.setAttribute('aria-label', '渲染后端')
  backend.dataset.level = 'warn'
  viewportFooter.append(status)
  advancedBody.append(backend)
  stage.append(frame, viewportFooter, actions)

  return {
    canvas,
    frame,
    sync(doc, activeShotId) {
      shotSelect.textContent = ''
      for (const item of doc.shots) {
        const option = make('option', undefined, `${item.id} ${item.label}`)
        option.value = item.id
        shotSelect.append(option)
      }
      const shot = doc.shots.find((item) => item.id === activeShotId) ?? doc.shots[0]
      const focusedShotId = shotList.contains(document.activeElement)
        ? document.activeElement?.closest<HTMLButtonElement>('.d3d-shot-link')?.dataset.shotId
        : undefined
      let shotButtonToFocus: HTMLButtonElement | undefined
      shotList.textContent = ''
      for (const item of doc.shots) {
        const active = item.id === shot?.id
        const listItem = make('li', active ? 'd3d-shot-item is-active' : 'd3d-shot-item')
        const button = make('button', 'd3d-shot-link')
        button.type = 'button'
        button.dataset.shotId = item.id
        if (item.id === focusedShotId) shotButtonToFocus = button
        if (active) button.setAttribute('aria-current', 'true')
        button.append(
          make('span', 'd3d-shot-id', item.id),
          make('span', 'd3d-shot-intent', item.intent || item.label),
          make('span', 'd3d-shot-state', active ? '编辑中' : '待制作'),
        )
        button.addEventListener('click', () => handlers.onShotSelect(item.id))
        listItem.append(button)
        shotList.append(listItem)
      }
      shotButtonToFocus?.focus()
      const activeIndex = Math.max(0, doc.shots.findIndex((item) => item.id === shot?.id))
      previousShot.disabled = activeIndex <= 0
      nextShot.disabled = activeIndex < 0 || activeIndex >= doc.shots.length - 1
      if (shot) {
        shotSelect.value = shot.id
        azimuth.sync(shot.azimuthDeg)
        elevation.sync(shot.elevationDeg)
        distance.sync(shot.distance)
        height.sync(shot.height)
        fov.sync(shot.fovDeg)
        aspectSelect.value = shot.aspect
        motionSelect.value = shot.motion?.preset ?? ''
        const frames = shot.motion?.frames.length ?? 0
        const duration = shot.motion?.frames.at(-1)?.time ?? 0
        motionHint.textContent =
          frames === 0
            ? '选一个运镜会从当前机位生成关键帧；导出三帧看一眼会不会出画。'
            : `当前运镜 ${frames} 帧 / ${duration} 秒；导出三帧（0 / 中段 / 末帧）能看出会不会出画或丢主体。`
        exportMotionButton.disabled = frames === 0 || exporting
        intentInput.value = shot.intent
        videoPromptInput.value = shot.videoPrompt
        shotSizeSelect.value = shot.distance <= 2 ? 'close' : (shot.distance >= 8 ? 'wide' : 'medium')
        viewSelect.value = shot.azimuthDeg === 0 ? 'front' : (shot.azimuthDeg === 90 ? 'side' : (shot.azimuthDeg === 180 ? 'back' : ''))
        pitchSelect.value = shot.elevationDeg >= 20 ? 'high' : 'level'
        motionStyleSelect.value = shot.motion?.preset === 'orbit' ? 'orbit' : (shot.motion?.preset === 'push-in' ? 'push' : 'fixed')
        referenceIdentity.textContent = ''
        const identities = [
          ...(shot.imageAssetId ? [`当前图片：${shot.imageAssetId}`] : []),
          ...shot.referenceAssetIds.map((id) => `参考：${id}`),
        ]
        if (identities.length === 0) {
          referenceIdentity.append(make('li', 'd3d-refs-empty', '当前镜头没有登记参考身份'))
        } else {
          for (const identity of identities) referenceIdentity.append(make('li', undefined, identity))
        }
      }
      exportAllButton.textContent = `全部回传（${doc.shots.length} 张）`

      const subject = doc.subjects[0]
      if (subject) {
        posX.sync(subject.position.x)
        posZ.sync(subject.position.z)
        yaw.sync((subject.yaw * 180) / Math.PI)
        let importedOption = subjectKindSelect.querySelector<HTMLOptionElement>('option[value="importedModel"]')
        if (subject.kind === 'importedModel') {
          importedOption ??= make('option')
          importedOption.value = 'importedModel'
          importedOption.textContent = `自定义：${subject.fileName ?? subject.modelId}`
          subjectKindSelect.append(importedOption)
        } else {
          importedOption?.remove()
        }
        subjectKindSelect.value = subject.kind
        const isStatic = subject.kind !== 'mannequin'
        poseSelect.disabled = isStatic
        poseHint.textContent = subject.kind === 'silverHairedGirl'
          ? '静态 GLB：无骨骼、无动画；可调整站位和朝向。需要摆姿时请显式切换「关节示意人偶」。'
          : (subject.kind === 'importedModel'
            ? '自定义静态模型不用于关节摆姿；可调整站位和整体朝向。'
            : '拖画面里的人偶关节也能改姿势（拖空白处仍是转机位）。')
        poseSelect.value = isStatic ? '' : (matchPosePreset(subject.pose, subject.bodyOffsetY ?? 0) ?? '')
      }

      const lights = doc.lights
      keyAzimuth.sync(lights.key.azimuthDeg)
      keyElevation.sync(lights.key.elevationDeg)
      keyIntensity.sync(lights.key.intensity)
      rimAzimuth.sync(lights.rim.azimuthDeg)
      rimElevation.sync(lights.rim.elevationDeg)
      rimEnabled.checked = lights.rim.enabled
      ambient.sync(lights.ambient.intensity)
    },
    setStatus(text) {
      status.textContent = text
    },
    setModelStatus(text, level = 'info') {
      modelStatus.textContent = text
      modelStatus.dataset.level = level
      modelStatus.setAttribute('role', level === 'error' ? 'alert' : 'status')
      modelStatus.setAttribute('aria-live', level === 'error' ? 'assertive' : 'polite')
    },
    setBackend(text, level = 'ok') {
      backend.textContent = text
      backend.title = text
      backend.dataset.level = level
    },
    setHistory(canUndo, canRedo) {
      canUndoNow = canUndo
      canRedoNow = canRedo
      syncEditButtons()
    },
    setSave(text, level = 'ok') {
      saveLine.textContent = text
      saveLine.title = text
      saveLine.dataset.level = level
    },
    setBusy(busy) {
      exporting = busy
      syncEditButtons()
      exportButton.disabled = busy
      exportAllButton.disabled = busy
      if (busy) exportMotionButton.disabled = true
      exportButton.textContent = busy ? '正在导出…' : '导出 PNG 回传画布'
    },
    setRefs(names, urls, onRemove) {
      const previousButtons = Array.from(refList.querySelectorAll<HTMLButtonElement>('.d3d-ref-remove'))
      const focusedRemoveIndex = previousButtons.findIndex((button) => button === document.activeElement)
      refList.textContent = ''
      if (names.length === 0) {
        refList.append(make('p', 'd3d-refs-empty', '还没有参考图。可以从这里的「选择文件」或工作台的「从素材库导入」送进来。'))
      } else {
        names.forEach((name, index) => {
          const item = make('div', 'd3d-ref')
          const image = make('img', 'd3d-ref-image')
          image.src = urls[index] ?? ''
          image.alt = name
          const label = make('span', 'd3d-ref-name', name)
          const remove = make('button', 'd3d-ref-remove', '移除')
          remove.type = 'button'
          remove.setAttribute('aria-label', `移除 ${name}`)
          remove.addEventListener('click', () => onRemove(index))
          item.append(image, label, remove)
          refList.append(item)
        })
      }
      if (focusedRemoveIndex >= 0) {
        const nextButtons = refList.querySelectorAll<HTMLButtonElement>('.d3d-ref-remove')
        const nextButton = nextButtons[Math.min(focusedRemoveIndex, nextButtons.length - 1)]
        if (nextButton) nextButton.focus()
        else pick.focus()
      }
    },
    destroy() {
      root.textContent = ''
    },
  }
}
