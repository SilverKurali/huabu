#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXCLUSIONS = [
  'apps/client/src/onboarding/NodeGuide.css 的 .ng-dot-* / circle.ng-dot-* 类型图例色',
  'apps/client/src/canvas/annotate/ImageAnnotateDialog.tsx 的作品标注色板',
]
const RUNTIME_NAMES = new Set(['--color-scheme'])
const ADMIN_RULES = new Set(['ghost-var', 'second-brand'])
const FONT_TOKENS = new Set(['--fs-micro', '--fs-meta', '--fs-label', '--fs-body', '--fs-subtitle', '--fs-heading', '--fs-page-title', '--fs-display', '--fs-dialog-title', '--base-size'])
const FONT_VALUES = new Set(['11px', '12px', '13px', '14px', '16px', '18px', '22px', '28px', '11', '12', '13', '14', '16', '18', '22', '28'])
const FALLBACKS = {
  '--brand': '#04caf6', '--brand-hover': '#3fdafd', '--on-brand': '#000000', '--accent': '#04caf6', '--selection': '#04caf6',
  '--body-bg': '#0d1114', '--float-bg': '#191e22', '--controls-bg': '#20262b',
  '--text-primary': '#f5f7fa', '--text-secondary': '#b2bbc5', '--text-tertiary': '#89949f',
  '--border-l1': '#ffffff12', '--border-l2': '#ffffff1c', '--border-l3': '#ffffff2b', '--control-border': '#89949f',
  '--success': '#22c55e', '--warning': '#f59e0b', '--danger': '#ef4444',
  '--canvas-bg': '#101315', '--canvas-node-bg': '#171b1f', '--canvas-node-border': '#2a3035',
  '--canvas-node-border-selected': '#04caf6', '--canvas-dot': '#343b40', '--edge': '#86909c',
  '--surface-page': '#0d1114', '--surface-canvas': '#101315', '--surface-panel': '#191e22',
  '--surface-raised': '#20262b', '--surface-hover': '#ffffff0f',
  '--stroke-subtle': '#ffffff12', '--stroke-strong': '#ffffff1c', '--stroke-emphasis': '#ffffff2b', '--stroke-control': '#89949f',
  '--field-bg': '#0d1114', '--field-fg': '#f5f7fa', '--field-border': '#89949f', '--field-focus-border': '#04caf6',
  '--button-primary-bg': '#04caf6', '--button-primary-fg': '#000000', '--button-primary-hover-bg': '#3fdafd',
  '--button-secondary-bg': '#20262b', '--button-secondary-fg': '#f5f7fa', '--button-secondary-border': '#89949f',
  '--dialog-bg': '#191e22', '--dialog-fg': '#f5f7fa', '--dialog-border': '#ffffff1c', '--dialog-shadow': '0 8px 24px rgb(0 0 0 / 32%)',
  '--menu-bg': '#191e22', '--menu-border': '#89949f', '--menu-item-hover-bg': '#ffffff0f',
  '--tooltip-bg': '#20262b', '--tooltip-fg': '#f5f7fa', '--toast-bg': '#20262b', '--toast-fg': '#f5f7fa',
  '--fs-micro': '11px', '--fs-meta': '12px', '--fs-label': '13px', '--fs-body': '14px', '--fs-subtitle': '16px',
  '--fs-heading': '18px', '--fs-page-title': '22px', '--fs-display': '28px', '--fs-dialog-title': '18px', '--base-size': '13px',
  '--font-weight-regular': '400', '--font-weight-medium': '500', '--font-weight-semibold': '600',
  '--leading-title': '1.35', '--leading-body': '1.75', '--leading-compact': '1.4', '--tracking-cjk': 'normal',
  '--space-1': '4px', '--space-2': '8px', '--space-3': '12px', '--space-4': '16px', '--space-5': '20px',
  '--space-6': '24px', '--space-8': '32px', '--space-12': '48px',
  '--radius-node': '12px', '--radius-toolbar': '14px', '--radius-button': '10px', '--radius-chip': '6px',
  '--radius-sm': '10px', '--radius-md': '12px', '--radius-lg': '14px', '--radius-control': '10px',
  '--radius-panel': '14px', '--dialog-radius': '14px',
  '--z-canvas': '0', '--z-node-sticky': '10', '--z-node-actions': '20', '--z-chrome': '30', '--z-dock': '40',
  '--z-overlay': '90', '--z-modal': '80', '--z-toast': '100',
  '--motion-instant': '100ms', '--motion-fast': '150ms', '--motion-enter': '250ms',
  '--ease-standard': 'cubic-bezier(0.2, 0, 0, 1)',
  '--control-h': '34px', '--control-h-compact': '32px', '--control-h-form': '36px',
  '--elev-flat': 'none', '--elev-ring': '0 0 0 1px #ffffff1c', '--elev-raised': '0 8px 24px rgb(0 0 0 / 32%)',
  '--focus-ring': '0 0 0 2px #04caf699', '--color-scheme': 'dark',
  '--brand-ink': 'var(--brand, #04caf6)',
  '--font-family': "system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', 'Source Han Sans SC', 'WenQuanYi Micro Hei', sans-serif",
  '--font-mono': "ui-monospace, 'SFMono-Regular', Consolas, 'Liberation Mono', monospace",
}

const TITLES = {
  'apps/client/src/pages/ProfileView.css': { '.pv-title': '--fs-page-title' },
  'apps/client/src/pages/ShareView.css': { '.sv-title': '--fs-page-title' },
  'apps/client/src/project/ProjectsView.css': { '.pw-title': '--fs-page-title', '.pw-modal-title': '--fs-dialog-title', '.pw-dialog-title': '--fs-dialog-title' },
  'apps/client/src/project/ProjectOverview.css': { '.po-title': '--fs-page-title' },
  'apps/client/src/project/ExploreView.css': { '.ev-title': '--fs-page-title' },
  'apps/client/src/project/RecycleView.css': { '.rv-title': '--fs-page-title' },
  'apps/client/src/project/VoiceLibraryView.css': { '.vl-title': '--fs-page-title' },
  'apps/client/src/project/CoursesView.css': { '.cv-title': '--fs-page-title', '.cv-detail-title': '--fs-dialog-title' },
  'apps/client/src/project/EventsView.css': { '.ev-title': '--fs-page-title', '.ev-detail-title': '--fs-dialog-title' },
  'apps/client/src/project/CharacterMarketView.css': { '.cm-title': '--fs-page-title', '.cm-modal-title': '--fs-dialog-title' },
  'apps/client/src/project/MarketView.css': { '.mv-title': '--fs-page-title', '.mv-modal-title h2': '--fs-dialog-title' },
  'apps/client/src/project/PublishDialog.css': { '.pd-title': '--fs-dialog-title' },
  'apps/client/src/onboarding/NodeGuide.css': { '.ng-head h2': '--fs-dialog-title' },
  'apps/client/src/studios/StudioLibraryPicker.css': { '.slp-title': '--fs-dialog-title' },
  'apps/client/src/components/LibraryPicker.css': { '.lp-title': '--fs-dialog-title' },
  'apps/client/src/task/TaskCenterDialog.css': { '.tc-title': '--fs-dialog-title' },
  'apps/client/src/canvas/nodes/ImageResultVersions.css': { '.ivc-title': '--fs-dialog-title' },
  'apps/client/src/canvas/storyboard/StoryboardDialog.css': { '.storyboard-title': '--fs-dialog-title' },
  'apps/client/src/canvas/storyboard-table/StoryboardTableDialog.css': { '.sbt-title': '--fs-dialog-title' },
  'apps/client/src/canvas/assembly/VideoAssemblyDialog.css': { '.assembly-title': '--fs-dialog-title' },
  'apps/client/src/canvas/media-library/MediaLibraryDialog.css': { '.ml-title': '--fs-dialog-title' },
  'apps/client/src/canvas/skill-library/SkillLibraryDialog.css': { '.sk-title': '--fs-dialog-title' },
  'apps/client/src/canvas/case-library/CaseLibraryDialog.css': { '.cl-title': '--fs-dialog-title' },
  'apps/client/src/canvas/video-clip/VideoClipDialog.css': { '.vc-title': '--fs-dialog-title' },
  'apps/client/src/canvas/transform/AudioTransformDialog.css': { '.at-title': '--fs-dialog-title' },
  'apps/client/src/canvas/snapshot/SnapshotDialog.css': { '.sn-title': '--fs-dialog-title' },
  // 该弹窗类名从 .dp- 改成 .dpr-：.dp- 前缀与 DirectorPanel.css（导演台面板）撞车，
  // 会互相套用 .dp-head / .dp-meta / .dp-preview 的样式。
  'apps/client/src/canvas/preset/DramaPresetDialog.css': { '.dpr-title': '--fs-dialog-title' },
  'apps/client/src/canvas/image-edit/ImageEditDialog.css': { '.ie-title': '--fs-dialog-title' },
  'apps/client/src/canvas/image-edit/ImageInpaintDialog.css': { '.ii-title': '--fs-dialog-title' },
  'apps/client/src/canvas/image-crop/ImageCropDialog.css': { '.ic-title': '--fs-dialog-title' },
  'apps/client/src/canvas/image-presets/ImagePresetsDialog.css': { '.ip-title': '--fs-dialog-title' },
  'apps/client/src/canvas/describe/ImageDescribeDialog.css': { '.id-title': '--fs-dialog-title' },
  'apps/client/src/canvas/annotate/ImageAnnotateDialog.css': { '.ia-title': '--fs-dialog-title' },
  'apps/client/src/canvas/audio-split/AudioSplitDialog.css': { '.as-title': '--fs-dialog-title' },
  'apps/client/src/canvas/contact-sheet/ContactSheetDialog.css': { '.cs-title': '--fs-dialog-title' },
  'apps/client/src/canvas/character/CharacterShareDialog.css': { '.cs-title': '--fs-dialog-title' },
  'apps/client/src/canvas/film-analysis/FilmAnalysisDialog.css': { '.fa-title': '--fs-dialog-title' },
  'apps/client/src/canvas/grid-split/ImageGridSplitDialog.css': { '.igs-title': '--fs-dialog-title' },
  'apps/client/src/canvas/frame-capture/VideoFrameCaptureDialog.css': { '.vfc-title': '--fs-dialog-title' },
  'apps/client/src/canvas/audio-extract/VideoAudioExtractDialog.css': { '.vae-title': '--fs-dialog-title' },
}

function walk(directory, output = []) {
  if (!fs.existsSync(directory)) return output
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) walk(absolute, output)
    else output.push(absolute)
  }
  return output
}

function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
}

export function varCalls(text) {
  const calls = []
  for (const match of text.matchAll(/\bvar\(/g)) {
    const offset = match.index
    let depth = 1
    let cursor = offset + 4
    for (; cursor < text.length && depth > 0; cursor += 1) {
      if (text[cursor] === '(') depth += 1
      else if (text[cursor] === ')') depth -= 1
    }
    if (depth !== 0) continue
    const body = text.slice(offset + 4, cursor - 1)
    let nested = 0
    let comma = -1
    for (let index = 0; index < body.length; index += 1) {
      if (body[index] === '(') nested += 1
      else if (body[index] === ')') nested -= 1
      else if (body[index] === ',' && nested === 0) { comma = index; break }
    }
    calls.push({
      offset,
      end: cursor,
      name: body.slice(0, comma < 0 ? body.length : comma).trim(),
      fallback: comma < 0 ? '' : body.slice(comma + 1).trim(),
    })
  }
  return calls
}

function maskVars(text) {
  let output = ''
  let last = 0
  for (const call of varCalls(text)) {
    if (call.offset < last) continue
    output += `${text.slice(last, call.offset)}__VAR__`
    last = call.end
  }
  return output + text.slice(last)
}

function mediaRanges(text) {
  const ranges = []
  for (const match of text.matchAll(/@media\s*\(prefers-reduced-motion:\s*no-preference\)/g)) {
    const start = text.indexOf('{', match.index)
    if (start < 0) continue
    let depth = 1
    let cursor = start + 1
    for (; cursor < text.length && depth > 0; cursor += 1) {
      if (text[cursor] === '{') depth += 1
      else if (text[cursor] === '}') depth -= 1
    }
    ranges.push([match.index, cursor])
  }
  return ranges
}

function normalized(value) {
  return value.toLowerCase().replace(/\s+/g, '').replace(/!important$/, '').replace(/['"],?$/, '')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function auditClientStyles({ root = DEFAULT_ROOT } = {}) {
  const sourceRoots = ['apps/client/src', 'apps/admin/src']
  const contractPath = path.join(root, 'design/contract/tokens.css')
  const contractText = fs.readFileSync(contractPath, 'utf8')
  const contractNames = new Set([...contractText.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]))
  const relativeAdminTest = (file) => {
    const rel = path.relative(root, file).split(path.sep).join('/')
    return rel.startsWith('apps/admin/src/') && (rel.includes('/__tests__/') || /\.(?:test|spec)\.tsx?$/.test(rel))
  }
  const files = sourceRoots.flatMap((directory) => walk(path.join(root, directory)))
    .filter((file) => /\.(?:css|tsx?)$/.test(file))
    .filter((file) => !relativeAdminTest(file))
    .sort()
  const sources = new Map(files.map((file) => [file, withoutComments(fs.readFileSync(file, 'utf8'))]))
  const definedNames = new Set([...contractNames, ...RUNTIME_NAMES])
  const findings = []
  const relative = (file) => path.relative(root, file).split(path.sep).join('/')
  const report = (file, offset, rule, detail, text) => {
    const rel = relative(file)
    if (rel.startsWith('apps/admin/src/') && !ADMIN_RULES.has(rule)) return
    findings.push({ file: rel, line: text.slice(0, offset).split('\n').length, rule, detail })
  }

  for (const [file, text] of sources) {
    const rel = relative(file)
    const isCss = file.endsWith('.css')
    const noPreference = mediaRanges(text)
    const insideNoPreference = (offset) => noPreference.some(([start, end]) => offset >= start && offset <= end)
    for (const call of varCalls(text)) {
      const antdRuntime = rel.startsWith('apps/admin/src/') && call.name.startsWith('--ant-')
      if (call.name.startsWith('--') && !antdRuntime && !definedNames.has(call.name)) report(file, call.offset, 'ghost-var', `${call.name} 未注册`, text)
      if (!call.fallback) report(file, call.offset, 'missing-fallback', `${call.name} 缺少回退`, text)
      const expected = FALLBACKS[call.name]
      if (expected && call.fallback && normalized(call.fallback) !== normalized(expected)) {
        report(file, call.offset, 'fallback', `${call.name} 回退应为 ${expected}，实际为 ${call.fallback}`, text)
      }
    }

    for (const match of text.matchAll(/(?:z-index|zIndex)\s*:\s*([^;}\n]+)/g)) {
      const value = match[1].trim().replace(/^['"`]/, '')
      if (!value.startsWith('var(--z-')) report(file, match.index, 'z-literal', match[0].trim(), text)
    }
    for (const match of text.matchAll(/font-size\s*:\s*([^;}\n]+)/g)) {
      const raw = match[1].trim().replace(/,\s*$/, '').replace(/!important\s*$/, '').trim()
      const token = raw.match(/var\(\s*(--[\w-]+)/)?.[1]
      const value = raw.replace(/^['"`]|['"`]$/g, '')
      if (token ? !FONT_TOKENS.has(token) : !FONT_VALUES.has(value) && value !== 'inherit') {
        report(file, match.index, 'font-scale', `${raw} 不在 8 档字阶`, text)
      }
    }
    for (const match of text.matchAll(/fontSize\s*:\s*(\d+(?:\.\d+)?)(?=\s*[,}])/g)) {
      if (!FONT_VALUES.has(match[1])) report(file, match.index, 'font-scale', `${match[1]} 不在 8 档字阶`, text)
    }
    for (const match of text.matchAll(/fontSize\s*:\s*(['"`])([^'"`]+)\1/g)) {
      const token = match[2].match(/var\(\s*(--[\w-]+)/)?.[1]
      if (token ? !FONT_TOKENS.has(token) : !FONT_VALUES.has(match[2]) && match[2] !== 'inherit') {
        report(file, match.index, 'font-scale', `${match[2]} 不在 8 档字阶`, text)
      }
    }
    if (isCss) {
      for (const match of text.matchAll(/\b(?:margin(?:-[\w]+)?|padding(?:-[\w]+)?|gap|row-gap|column-gap|inset|top|right|bottom|left)\s*:\s*([^;}\n]+)/g)) {
        const value = maskVars(match[1])
        for (const size of value.matchAll(/\b(20|24|32)(?:px)?\b/g)) {
          report(file, match.index + size.index, 'space-atom', `${size[0]} 应使用对应 space token`, text)
        }
      }
    } else {
      for (const match of text.matchAll(/\b(?:margin(?:Top|Right|Bottom|Left)?|padding(?:Top|Right|Bottom|Left)?|gap|rowGap|columnGap)\s*:\s*(\d+(?:\.\d+)?)(?=\s*[,}])/g)) {
        if (['20', '24', '32'].includes(match[1])) report(file, match.index, 'space-atom', `${match[1]} 应使用对应 space token`, text)
      }
      for (const match of text.matchAll(/\b(?:margin(?:Top|Right|Bottom|Left)?|padding(?:Top|Right|Bottom|Left)?|gap|rowGap|columnGap)\s*:\s*(['"`])([^'"`]+)\1/g)) {
        const value = maskVars(match[2])
        for (const size of value.matchAll(/\b(20|24|32)px\b/g)) report(file, match.index + size.index, 'space-atom', `${size[0]} 应使用对应 space token`, text)
      }
    }
    const checkRadius = (offset, value) => {
      const masked = maskVars(value)
      const allowedScale = masked.replace(/calc\(__VAR__\s*\*\s*[^)]+\)/g, '')
      const residual = allowedScale.replace(/0|50%/g, '').replace(/[\s,'"`]/g, '')
      if (/\d|px|calc\(/.test(residual)) report(file, offset, 'radius', `圆角必须使用三档 token 或 0/50%：${value.trim()}`, text)
    }
    if (isCss) {
      for (const match of text.matchAll(/border-radius\s*:\s*([^;}\n]+)/g)) checkRadius(match.index, match[1])
    } else {
      for (const match of text.matchAll(/borderRadius\s*:\s*(\d+(?:\.\d+)?)(?=\s*[,}])/g)) {
        if (match[1] !== '0') checkRadius(match.index, match[1])
      }
      for (const match of text.matchAll(/borderRadius\s*:\s*(\d+(?:\.\d+)?\s*\*\s*zoom)/g)) checkRadius(match.index, match[1])
      for (const match of text.matchAll(/borderRadius\s*:\s*(['"`])([^'"`]+)\1/g)) checkRadius(match.index, match[2])
    }
    for (const match of text.matchAll(/calc\(\s*var\(\s*--space-[\w-]+[^)]*\)\s*[+-]\s*[\d.]+(?:px)?/g)) {
      report(file, match.index, 'non-grid-space', `不得用 calc 保留非 4pt 间距：${match[0]}`, text)
    }
    for (const match of text.matchAll(/transition(?:-[\w]+)?\s*:\s*([^;}\n]+)/g)) {
      const raw = match[1]
      const masked = maskVars(raw)
      if (/\bbox-shadow\b/.test(masked)) report(file, match.index, 'forbidden-shadow-transition', '阴影状态直接呈现，不得持续过渡 box-shadow', text)
      if (/(?:\d+(?:\.\d+)?m?s\b|\bease(?:-in|-out|-in-out)?\b|cubic-bezier\s*\()/.test(masked)) {
        report(file, match.index, 'motion-token', `transition 使用原始时长/曲线：${raw.trim()}`, text)
      }
      if (/\b(?:left|top|width|all)\b/.test(masked)) report(file, match.index, 'forbidden-spatial-transition', raw.trim(), text)
      if (/\b(?:transform|scale|translate|rotate)\b/.test(masked) && (!isCss || !insideNoPreference(match.index))) {
        report(file, match.index, 'reduced-motion', '空间 transition 必须位于 no-preference', text)
      }
    }
    for (const match of text.matchAll(/animation\s*:\s*([^;}\n]+)/g)) {
      const raw = match[1]
      const masked = maskVars(raw)
      if (/(?:\d+(?:\.\d+)?m?s\b|\bease(?:-in|-out|-in-out)?\b|cubic-bezier\s*\()/.test(masked)) {
        report(file, match.index, 'motion-token', `animation 使用原始时长/曲线：${raw.trim()}`, text)
      }
      if (!/^\s*['"`]?none['"`]?,?\s*$/.test(raw) && (!isCss || !insideNoPreference(match.index))) {
        report(file, match.index, 'reduced-motion', '动画必须位于 no-preference；inline 动画应迁到 CSS', text)
      }
    }
    if (isCss) {
      for (const match of text.matchAll(/(^|\n)([^{}@][^{}]*)\{([^{}]*)\}/g)) {
        const selector = match[2].trim()
        if (!/(?::hover|connectingto|connectingfrom)/.test(selector)) continue
        if (!/\b(?:transform|scale|translate|rotate|box-shadow)\s*:/.test(match[3])) continue
        if (!insideNoPreference(match.index)) {
          report(file, match.index, 'reduced-motion', `hover/连接态 transform 或 box-shadow 必须位于 no-preference：${selector}`, text)
        }
      }
    }
    for (const match of text.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\}/g)) {
      if (/transition\s*:\s*none/.test(match[1])) report(file, match.index, 'reduced-motion', 'reduce 不得关闭非空间颜色反馈', text)
    }
    for (const match of text.matchAll(/(?:fillStyle|strokeStyle)\s*=\s*['"`](?:var\(|color-mix\()/g)) {
      report(file, match.index, 'canvas-css-var', 'Canvas2D 不解析 CSS var()/color-mix() 字符串', text)
    }
    const lines = text.split('\n')
    let offset = 0
    for (const line of lines) {
      const exemptLegend = rel.endsWith('NodeGuide.css') && /(?:^|\s)(?:circle\.)?\.?ng-dot-/.test(line)
      const exemptContent = rel.endsWith('canvas/annotate/ImageAnnotateDialog.tsx')
      if (!exemptLegend && !exemptContent) {
        for (const match of line.matchAll(/#(?:4c8dff|6aa8ff|3b82f6|5b8def|6c8cff|6366f1)|rgba\(\s*76\s*,\s*141\s*,\s*255/gi)) {
          report(file, offset + match.index, 'second-brand', match[0], text)
        }
      }
      offset += line.length + 1
    }
  }

  for (const [file, selectors] of Object.entries(TITLES)) {
    const absolute = path.join(root, file)
    if (!sources.has(absolute)) continue
    const text = sources.get(absolute)
    for (const [selector, token] of Object.entries(selectors)) {
      const pattern = new RegExp(`${escapeRegExp(selector)}\\s*\\{[^}]*font-size\\s*:\\s*var\\(${token},\\s*${FALLBACKS[token]}\\)`, 'm')
      if (!pattern.test(text)) findings.push({ file, line: 1, rule: 'title-token', detail: `${selector} 应使用 var(${token}, ${FALLBACKS[token]})` })
    }
  }

  const topBarPath = path.join(root, 'apps/client/src/canvas/TopBar.css')
  if (sources.has(topBarPath) && !/\.tb-bar\s*\{[^}]*z-index:\s*var\(--z-chrome,\s*30\)/m.test(sources.get(topBarPath))) {
    findings.push({ file: 'apps/client/src/canvas/TopBar.css', line: 1, rule: 'topbar-layer', detail: '.tb-bar 必须使用 --z-chrome:30' })
  }
  const selectPath = path.join(root, 'apps/client/src/components/Select.css')
  if (sources.has(selectPath) && !/\.hb-select:hover:not\(:disabled\)/.test(sources.get(selectPath))) {
    findings.push({ file: 'apps/client/src/components/Select.css', line: 1, rule: 'select-hover', detail: 'hover 不得使用 :where 归零优先级' })
  }
  const sidePanelPath = path.join(root, 'apps/client/src/canvas/SidePanel.css')
  if (sources.has(sidePanelPath)) {
    const text = sources.get(sidePanelPath)
    if (!/\.sp-inner\s*\{[^}]*position:\s*absolute[^}]*right:\s*0/m.test(text) || /margin-right:\s*-\d/.test(text)) {
      findings.push({ file: 'apps/client/src/canvas/SidePanel.css', line: 1, rule: 'side-panel-geometry', detail: '内层必须 absolute 右锚定，禁止负 margin 双重位移' })
    }
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule))
  return { findings, scanned: files.length, exclusions: EXCLUSIONS }
}

function main() {
  const result = auditClientStyles()
  for (const finding of result.findings) console.error(`${finding.file}:${finding.line} [${finding.rule}] ${finding.detail}`)
  console.log(`扫描 ${result.scanned} 个 client/admin CSS/TS/TSX（含 index.css）；违规 ${result.findings.length}`)
  console.log('排除项：')
  for (const exclusion of result.exclusions) console.log(`- ${exclusion}`)
  if (result.findings.length > 0) process.exitCode = 1
  else console.log('✔ client 全量规则及 admin 生产源码 ghost/第二品牌检查通过')
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) main()
