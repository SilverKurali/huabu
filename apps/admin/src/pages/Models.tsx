import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  Drawer,
  Input,
  InputNumber,
  message,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  type TableProps,
} from 'antd'
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'

import {
  backfillModelParams,
  bulkCreateModels,
  createModel,
  deleteModel,
  getAvailableModels,
  getModelCatalog,
  getModels,
  getProviders,
  patchModel,
  type AvailableModel,
  type ModelCatalogResponse,
  type ModelRow,
  type ProviderRow,
} from '../api'
import { CodeText, ErrorState, PageHeader } from '../components/ui'
import {
  describeBilling,
  diffFields,
  draftTextToParams,
  draftToPatch,
  paramsToDraftText,
  unitLabel,
  type FieldChange,
  type ModelDraft,
} from '../modelBilling'

import './config-pages.css'

const KIND_LABEL: Record<string, string> = {
  image: '图片',
  edit: '编辑',
  text: '文本',
  video: '视频',
  audio: '音频',
  transcribe: '语音识别',
}

// 媒体编辑能力操作名 → 后台显示名（R86）：上架「媒体编辑能力」模型时选
const MEDIA_OPERATION_LABEL: Record<string, string> = {
  remove_background: '去背景',
  matting: '抠图（SAM）',
  erase: '擦除',
  redraw: '重绘',
  outpaint: '扩图',
  relight: '补光',
  upscale: '高清放大',
  video_enhance: '视频增强',
  subtitle_erase: '视频去字幕',
  video_matting: '视频抠图',
  audio_separate: '人声分离',
}

/** 分类 tab 的固定顺序：按运营找东西的习惯排（文本→图片→编辑→音频→视频→转文字），不用 Record 的声明顺序 */
const KIND_TAB_ORDER = ['text', 'image', 'edit', 'audio', 'video', 'transcribe'] as const

/** 「其它」兜住 kind 不在 KIND_LABEL 里的历史行：任何 tab 都兜不住的话，这些行会凭空消失 */
const OTHER_KIND = 'other'

function kindTabOf(kind: string): string {
  return KIND_LABEL[kind] ? kind : OTHER_KIND
}

// 计费 chip 与列表「扣费方式」列同源（describeBilling().kind），避免筛出来的和看到的打架：
// 免费 = 免费通道；付费 = 一切非免费；按次 = 固定价；按 token = 文本按量结算
const BILLING_CHIPS = [
  { key: 'free', label: '免费' },
  { key: 'paid', label: '付费' },
  { key: 'call', label: '按次' },
  { key: 'token', label: '按 Token' },
] as const

const STATUS_CHIPS = [
  { key: 'enabled', label: '已上架' },
  { key: 'disabled', label: '已停用' },
] as const

const CHIP_LABEL: Record<string, string> = {
  free: '免费',
  paid: '付费',
  call: '按次',
  token: '按 token',
  enabled: '已上架',
  disabled: '已停用',
}

/** 筛选记忆的键名（写死，运营换机器/刷新都能对上） */
const FILTER_KEY = 'huabu_admin_models_filters'
const PAGE_SIZES = [20, 50, 100]

interface SavedFilters {
  search: string
  kind: string
  billing: string[]
  status: string[]
  providers: string[]
  grouped: boolean
  pageSize: number
}

/** 读筛选记忆：只认自己写过的形状，手改坏/别的版本写坏的值一律当没存 */
function readSavedFilters(): Partial<SavedFilters> {
  try {
    const raw = localStorage.getItem(FILTER_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Partial<SavedFilters>
    if (!parsed || typeof parsed !== 'object') return {}
    const strs = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    return {
      search: typeof parsed.search === 'string' ? parsed.search : '',
      kind: typeof parsed.kind === 'string' ? parsed.kind : 'all',
      billing: strs(parsed.billing),
      status: strs(parsed.status),
      providers: strs(parsed.providers),
      grouped: Boolean(parsed.grouped),
      pageSize: PAGE_SIZES.includes(Number(parsed.pageSize)) ? Number(parsed.pageSize) : 20,
    }
  } catch {
    return {}
  }
}

function toggleIn(list: string[], key: string): string[] {
  return list.includes(key) ? list.filter((k) => k !== key) : [...list, key]
}

// 这是**供应商成本口径**，不是对用户的计费方式；枚举名不直出给运营看。
// per_second / per_1k_char 在当前后端只是标签，不参与计价，所以选项里要写明。
const UNIT_OPTIONS = [
  { value: 'per_image', label: '按张记录成本' },
  { value: 'per_call', label: '按次记录成本' },
  { value: 'per_1m_token', label: '按百万 token 记录成本（仅文本模型按量计费）' },
  { value: 'per_second', label: '按秒记录成本（仅成本口径，不参与计价）' },
  { value: 'per_1k_char', label: '按千字记录成本（仅成本口径，不参与计价）' },
]

function draftFrom(row: ModelRow): ModelDraft {
  const paramsText = paramsToDraftText(row.supported_params)
  return {
    cost_unit: row.cost_unit ?? 'per_call',
    cost_input: row.cost_input ?? 0,
    cost_output: row.cost_output ?? 0,
    margin: row.margin ?? 1.2,
    credit_rate: row.credit_rate,
    is_free: Boolean(row.is_free),
    // 后端对免费积分要求 1..10000（0 等于"免费模型无限白用"，会被拒）；
    // 老数据可能是 undefined 或 0，进抽屉时就归一到 1，保存前运营能在 diff 里看到这次修正
    free_credit_rate:
      row.free_credit_rate && row.free_credit_rate >= 1 ? row.free_credit_rate : 1,
    enabled: row.enabled,
    paramsRatios: paramsText.ratios,
    paramsResolutions: paramsText.resolutions,
    paramsDurations: paramsText.durations,
  }
}

function fmtVal(v: FieldChange['before'] | FieldChange['after']): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'boolean') return v ? '是' : '否'
  return String(v)
}

/** R90：把 supported_params 压成一行摘要；null/空 = 未声明（客户端用通用兜底） */
function paramsSummary(params: ModelRow['supported_params']): { text: string; full: string } | null {
  if (!params) return null
  const ratios = params.ratios ?? []
  const resolutions = params.resolutions ?? []
  const durations = params.durations ?? []
  if (!ratios.length && !resolutions.length && !durations.length) return null
  const full = [
    ratios.length ? `比例 ${ratios.join(' / ')}` : '',
    resolutions.length ? `分辨率 ${resolutions.join(' / ')}` : '',
    durations.length ? `时长 ${durations.map((d) => `${d}s`).join(' / ')}` : '',
  ]
    .filter(Boolean)
    .join('；')
  // 档位多时列只显示计数，完整档位放 Tooltip
  const short =
    ratios.length + resolutions.length + durations.length > 8
      ? [
          ratios.length ? `${ratios.length} 档比例` : '',
          resolutions.length ? `${resolutions.length} 档分辨率` : '',
          durations.length ? `${durations.length} 档时长` : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : full
  return { text: short, full }
}

/**
 * 模型/定价。
 *
 * 历史事故（附录 A15）：旧版把 InputNumber.onChange 直接接到 PUT，
 * 运营把 15 改成 20 的路上，`1`、`2` 都已经真实落库计费。
 * 所以本页只做三件事：列表只读 → 抽屉里改草稿 → 保存前弹 diff，确认后只发一次 PUT。
 */
export default function Models() {
  const [rows, setRows] = useState<ModelRow[]>([])
  const [providers, setProviders] = useState<ProviderRow[]>([])
  const [savedFilters] = useState(readSavedFilters)
  const [search, setSearch] = useState(savedFilters.search ?? '')
  /** 分类 tab：'all' 或 KIND_LABEL 的键；'other' 兜历史未知类型 */
  const [kindTab, setKindTab] = useState(savedFilters.kind ?? 'all')
  const [billingChips, setBillingChips] = useState<string[]>(savedFilters.billing ?? [])
  const [statusChips, setStatusChips] = useState<string[]>(savedFilters.status ?? [])
  const [providerFilters, setProviderFilters] = useState<string[]>(savedFilters.providers ?? [])
  /** 按供应商分组 / 平铺 */
  const [grouped, setGrouped] = useState(savedFilters.grouped ?? false)
  const [pageSize, setPageSize] = useState(savedFilters.pageSize ?? 20)
  /** 勾选行（批量上/下架）：分组视图与平铺视图共用同一份选择 */
  const [selectedUids, setSelectedUids] = useState<string[]>([])
  const [batch, setBatch] = useState<{
    running: boolean
    done: number
    total: number
    failures: string[]
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [editing, setEditing] = useState<ModelRow | null>(null)
  const [draft, setDraft] = useState<ModelDraft | null>(null)
  const [pendingDiff, setPendingDiff] = useState<FieldChange[] | null>(null)
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)

  const [adding, setAdding] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importProvider, setImportProvider] = useState('')
  const [candidates, setCandidates] = useState<AvailableModel[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [form, setForm] = useState<Record<string, unknown>>({})

  const [catalogOpen, setCatalogOpen] = useState(false)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [catalogData, setCatalogData] = useState<ModelCatalogResponse | null>(null)

  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true)
    setCatalogError('')
    try {
      const res = await getModelCatalog()
      setCatalogData(res)
    } catch (e) {
      setCatalogError((e as Error).message || '加载已上架模型目录失败')
    } finally {
      setCatalogLoading(false)
    }
  }, [])

  const openCatalog = () => {
    setCatalogOpen(true)
    void loadCatalog()
  }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setRows(await getModels())
      setError('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    // 模板/供应商列表失败不该挡住模型页主流程，但也不能静默吞掉（附录 A27）
    getProviders()
      .then(setProviders)
      .catch((e) => message.warning(`供应商列表加载失败：${(e as Error).message}`))
  }, [load])

  const providerNames = useMemo(() => {
    const set = new Set<string>()
    for (const r of rows) if (r.provider_name) set.add(r.provider_name)
    return [...set].sort()
  }, [rows])

  // 筛选分两段：先算「除分类 tab 之外的其它条件」（baseFiltered），tab 上的数字用它来数。
  // 这样切到「图片」时，其它 tab 的数字仍然是"点下去会剩多少"，不会自相矛盾。
  const baseFiltered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter((r) => {
      if (providerFilters.length && !providerFilters.includes(r.provider_name ?? '')) return false
      if (statusChips.length && !statusChips.includes(r.enabled ? 'enabled' : 'disabled')) return false
      if (billingChips.length) {
        const kind = describeBilling(r).kind
        const hit = billingChips.some((k) =>
          k === 'free'
            ? kind === 'free'
            : k === 'paid'
              ? kind !== 'free'
              : k === 'token'
                ? kind === 'paid-token'
                : k === 'call'
                  ? kind === 'paid-fixed'
                  : false,
        )
        if (!hit) return false
      }
      if (!q) return true
      return (
        r.display_name.toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q) ||
        (r.provider_name ?? '').toLowerCase().includes(q)
      )
    })
  }, [rows, search, providerFilters, statusChips, billingChips])

  const kindCounts = useMemo(() => {
    const counts: Record<string, number> = { all: baseFiltered.length }
    for (const r of baseFiltered) {
      const k = kindTabOf(r.kind)
      counts[k] = (counts[k] ?? 0) + 1
    }
    return counts
  }, [baseFiltered])

  const filtered = useMemo(
    () => (kindTab === 'all' ? baseFiltered : baseFiltered.filter((r) => kindTabOf(r.kind) === kindTab)),
    [baseFiltered, kindTab],
  )

  // 分组视图：按供应商折叠；组头要能直接看出「多少个、其中免费几个」
  const groups = useMemo(() => {
    const map = new Map<string, ModelRow[]>()
    for (const r of filtered) {
      const name = r.provider_name ?? '未标注供应商'
      const list = map.get(name)
      if (list) list.push(r)
      else map.set(name, [r])
    }
    return [...map.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], 'zh-Hans-CN'))
      .map(([name, items]) => ({
        name,
        items,
        free: items.filter((r) => describeBilling(r).kind === 'free').length,
      }))
  }, [filtered])

  const kindOptions = useMemo(
    () => [
      { value: 'all', label: `全部 ${kindCounts.all ?? 0}` },
      ...KIND_TAB_ORDER.map((k) => ({ value: k, label: `${KIND_LABEL[k]} ${kindCounts[k] ?? 0}` })),
      { value: OTHER_KIND, label: `其它 ${kindCounts[OTHER_KIND] ?? 0}` },
    ],
    [kindCounts],
  )

  // 已选条件回显：分类 tab 也算一条，免得只看上面的 tab 忘了自己筛过
  const activeChips = useMemo(() => {
    const chips: { key: string; label: string; onClose: () => void }[] = []
    if (kindTab !== 'all') {
      const label = kindTab === OTHER_KIND ? '其它' : (KIND_LABEL[kindTab] ?? kindTab)
      chips.push({ key: `kind:${kindTab}`, label: `类型：${label}`, onClose: () => setKindTab('all') })
    }
    for (const k of billingChips) {
      chips.push({
        key: `billing:${k}`,
        label: CHIP_LABEL[k] ?? k,
        onClose: () => setBillingChips((v) => v.filter((x) => x !== k)),
      })
    }
    for (const k of statusChips) {
      chips.push({
        key: `status:${k}`,
        label: CHIP_LABEL[k] ?? k,
        onClose: () => setStatusChips((v) => v.filter((x) => x !== k)),
      })
    }
    for (const name of providerFilters) {
      chips.push({
        key: `provider:${name}`,
        label: `供应商：${name}`,
        onClose: () => setProviderFilters((v) => v.filter((x) => x !== name)),
      })
    }
    return chips
  }, [kindTab, billingChips, statusChips, providerFilters])

  const hasFilters = activeChips.length > 0 || search.trim() !== ''

  function clearAllFilters() {
    setSearch('')
    setKindTab('all')
    setBillingChips([])
    setStatusChips([])
    setProviderFilters([])
  }

  // 筛选记忆：写 localStorage。隐私模式/配额满时静默失败——记住筛选不是主流程，不能因为它报错
  useEffect(() => {
    const payload: SavedFilters = {
      search,
      kind: kindTab,
      billing: billingChips,
      status: statusChips,
      providers: providerFilters,
      grouped,
      pageSize,
    }
    try {
      localStorage.setItem(FILTER_KEY, JSON.stringify(payload))
    } catch {
      /* 存不了就算了 */
    }
  }, [search, kindTab, billingChips, statusChips, providerFilters, grouped, pageSize])

  function openDrawer(row: ModelRow) {
    setEditing(row)
    setDraft(draftFrom(row))
    setNotice('')
    setPendingDiff(null)
  }

  function closeDrawer() {
    setEditing(null)
    setDraft(null)
    setPendingDiff(null)
    setNotice('')
  }

  function requestSave() {
    if (!editing || !draft) return
    // R90：分辨率/时长必须是数字，解析失败先拦下来（别等后端 400）
    if (draftTextToParams(draft) === null) {
      message.error('分辨率和时长只能填数字，用逗号分隔（如 1024, 1536）')
      return
    }
    const diff = diffFields(editing, draft)
    if (diff.length === 0) {
      setNotice('没有改动')
      return
    }
    setNotice('')
    setPendingDiff(diff)
  }

  async function doSave() {
    if (!editing || !pendingDiff || !draft) return
    setSaving(true)
    try {
      await patchModel(editing.uid, draftToPatch(pendingDiff, draft))
      message.success(`已保存 ${pendingDiff.length} 处改动`)
      setPendingDiff(null)
      closeDrawer()
      await load()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function loadCandidates(pid: string) {
    setImportProvider(pid)
    setCandidates([])
    setSelected([])
    if (!pid) return
    try {
      const list = await getAvailableModels(pid)
      setCandidates(list)
      setSelected(list.filter((m) => !m.registered).map((m) => m.id))
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  async function doImport() {
    if (!importProvider || selected.length === 0) return
    try {
      const picked = candidates.filter((m) => selected.includes(m.id) && !m.registered)
      const res = await bulkCreateModels(
        importProvider,
        picked.map((m) => ({
          id: m.id,
          display_name: m.display_name,
          kind: m.kind,
          credit_rate: m.credit_rate,
          supports_reference: m.supports_reference,
          enabled: true,
          sort: 100,
        })),
      )
      message.success(`已上架 ${res.created} 个模型${res.skipped ? `，跳过 ${res.skipped} 个已存在的` : ''}`)
      setImportOpen(false)
      await load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  async function submitNew() {
    try {
      await createModel(form)
      message.success('已上架模型')
      setAdding(false)
      setForm({})
      await load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  async function remove(row: ModelRow) {
    try {
      await deleteModel(row.uid)
      message.success('已下架')
      await load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  // R90 补漏：存量模型 supported_params 仍为 NULL 时，按模型名自动匹配回填；
  // 已手动填过的、媒体编辑能力行都不动。幂等，可重复点。
  async function backfillParams() {
    try {
      const res = await backfillModelParams()
      message.success(res.updated > 0 ? `已回填 ${res.updated} 个模型的生成参数` : '没有需要回填的模型')
      await load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const selectedRows = useMemo(
    () => rows.filter((r) => selectedUids.includes(r.uid)),
    [rows, selectedUids],
  )

  /**
   * 批量上架 / 下架：没有批量接口，就走现有单条 PUT 串行执行
   * （后端这周有人在改，不新增路由、不动契约）。
   * 只对"目标状态还不一样"的行发请求——已经是目标状态的不白跑一遍，也就不会误报失败。
   */
  async function runBatch(enabled: boolean) {
    if (batch?.running) return
    const targets = selectedRows.filter((r) => r.enabled !== enabled)
    if (targets.length === 0) {
      message.info(`所选 ${selectedRows.length} 个模型都已是「${enabled ? '已上架' : '已停用'}」`)
      return
    }
    setBatch({ running: true, done: 0, total: targets.length, failures: [] })
    const failures: string[] = []
    for (let i = 0; i < targets.length; i += 1) {
      const row = targets[i]
      try {
        await patchModel(row.uid, { enabled })
      } catch (e) {
        // 单条失败不中断：串行跑完，最后汇总，运营能一次看清哪些没成
        failures.push(`${row.display_name}：${(e as Error).message}`)
      }
      setBatch({ running: true, done: i + 1, total: targets.length, failures: [...failures] })
    }
    setBatch({ running: false, done: targets.length, total: targets.length, failures })
    if (failures.length === 0) {
      message.success(`已${enabled ? '上架' : '下架'} ${targets.length} 个模型`)
    } else {
      message.error(
        `${enabled ? '上架' : '下架'}完成 ${targets.length - failures.length} 个，失败 ${failures.length} 个`,
      )
    }
    await load()
  }

  // 勾选/取消勾选不该顺带打开详情抽屉
  const rowProps = (row: ModelRow) => ({
    className: 'cfg-row-clickable',
    onClick: (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest('.ant-table-selection-column')) return
      openDrawer(row)
    },
  })

  const rowSelection: TableProps<ModelRow>['rowSelection'] = {
    selectedRowKeys: selectedUids,
    onChange: (keys) => setSelectedUids(keys as string[]),
  }

  const billing = editing ? describeBilling(editing) : null
  // 成本字段的作用按模型类型分开说：付费文本模型参与按量结算，其它模型只作成本记录
  // 按量文本模型的这个数只是"提交时先押"，别让运营以为它就是最终扣费
  const rateLabel = billing?.kind === 'paid-token' ? '预扣积分（提交时先押）' : '每次扣多少积分'
  const costHint =
    billing?.kind === 'paid-token'
      ? '按量结算：成本价、毛利系数与实际 token 用量共同决定用户最终被扣多少；上面那笔预扣只是提交时先押。'
      : '只作供应商成本记录与对账；用户扣费由上面「用户扣费」决定，与本区无关。'

  const modelColumns: TableProps<ModelRow>['columns'] = [
      {
        title: '模型',
        dataIndex: 'display_name',
        width: 300,
        ellipsis: { showTitle: false },
        render: (v: string, row) => (
          <Tooltip title={`${v} · ${row.id}`} placement="topLeft">
            <div style={{ lineHeight: 1.35 }}>
              <div style={{ fontSize: 13 }}>{v}</div>
              <CodeText>{row.id}</CodeText>
            </div>
          </Tooltip>
        ),
      },
      {
        title: '类型',
        dataIndex: 'kind',
        width: 84,
        render: (k: string, row: ModelRow) => (
          <>
            <Tag>{KIND_LABEL[k] ?? k}</Tag>
            {row.media_operation ? (
              <Tag>{MEDIA_OPERATION_LABEL[row.media_operation] ?? row.media_operation}</Tag>
            ) : null}
          </>
        ),
      },
      {
        title: '供应商',
        dataIndex: 'provider_name',
        width: 130,
        ellipsis: { showTitle: false },
        render: (v: string) => (
          <Tooltip title={v ?? '—'} placement="topLeft">
            <Tag>{v ?? '—'}</Tag>
          </Tooltip>
        ),
      },
      {
        // 一列说清"怎么扣"：免费分 / 预扣 + 按量 / 固定价，悬停给出完整口径
        title: '扣费方式',
        width: 200,
        render: (_, row) => {
          const info = describeBilling(row)
          const color = info.kind === 'free' ? 'green' : 'default'
          return (
            <Tooltip title={info.detail} placement="topLeft">
              <span style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                <Tag color={color}>{info.kind === 'free' ? '免费' : '付费'}</Tag>
                {info.label}
              </span>
            </Tooltip>
          )
        },
      },
      {
        // R90：模型声明的可调参数（比例/分辨率/秒数）；未声明的显示兜底说明
        title: '生成参数',
        width: 190,
        render: (_, row) => {
          const summary = paramsSummary(row.supported_params)
          if (!summary) return <span style={{ color: 'var(--text-tertiary)' }}>通用默认</span>
          return (
            <Tooltip title={summary.full} placement="topLeft">
              <span style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{summary.text}</span>
            </Tooltip>
          )
        },
      },
      {
        title: '状态',
        dataIndex: 'enabled',
        width: 90,
        render: (v: boolean) =>
          v ? <Tag color="green">已上架</Tag> : <Tag color="orange">已停用</Tag>,
      },
      {
        title: '操作',
        width: 150,
        fixed: 'right',
        render: (_, row) => (
          <Space onClick={(e) => e.stopPropagation()}>
            <Button size="small" type="link" onClick={() => openDrawer(row)}>
              详情 / 调价
            </Button>
            <Popconfirm
              title={`下架「${row.display_name}」？`}
              description="下架后客户端看不到它；已生成的作品不受影响。"
              onConfirm={() => void remove(row)}
            >
              <Button size="small" type="link" danger>
                下架
              </Button>
            </Popconfirm>
          </Space>
        ),
      },
    ]


  return (
    <div className="config-page cp-models">
      <PageHeader
        title="模型 / 定价"
        hint="在这里决定每个模型收多少积分、哪些模型上架。改完点保存，确认前后差异后才会生效。"
      />

      {/* 动作与筛选分开：动作在上面一行，筛选成组在下面一行 */}
      <div className="cfg-toolbar">
        <Space>
          <Button type="primary" onClick={() => setImportOpen(true)}>
            从供应商导入
          </Button>
          <Button onClick={() => setAdding(true)}>手动添加</Button>
          <Popconfirm
            title="回填存量生成参数？"
            description="按模型名自动匹配比例 / 分辨率 / 时长，只补仍为空的行，已改过的不会覆盖。"
            okText="回填"
            cancelText="取消"
            onConfirm={() => void backfillParams()}
          >
            <Button>一键回填参数</Button>
          </Popconfirm>
          <Button onClick={openCatalog}>已上架目录</Button>
          <Button onClick={() => void load()}>刷新</Button>
        </Space>
        <span className="cfg-sub">
          {rows.length === 0 ? '' : `共 ${rows.length} 个模型${filtered.length === rows.length ? '' : `，筛选出 ${filtered.length} 个`}`}
        </span>
      </div>

      {/* 筛选面板：分类 + 快捷筛选 + 搜索收在同一容器 */}
      <div className="cfg-filter-box">
        {/* 分类分段控件：每类都带数量徽标，点一下只看这一类 */}
        <div className="cfg-kinds" role="group" aria-label="模型分类">
        <Segmented
          value={kindTab}
          onChange={(v) => setKindTab(String(v))}
          options={kindOptions}
        />
      </div>

      {/* 快捷筛选：chip 点一下就生效、再点一下取消；供应商沿用下拉（改成可多选，为空 = 不限） */}
      <div className="cfg-filterbar">
        <div className="cfg-chip-group" role="group" aria-label="计费方式筛选">
          <span className="cfg-chip-label">计费</span>
          {BILLING_CHIPS.map((c) => (
            <button
              key={c.key}
              type="button"
              className="cfg-chip"
              aria-pressed={billingChips.includes(c.key)}
              onClick={() => setBillingChips((v) => toggleIn(v, c.key))}
            >
              {c.label}
            </button>
          ))}
        </div>
        <div className="cfg-chip-group" role="group" aria-label="上架状态筛选">
          <span className="cfg-chip-label">状态</span>
          {STATUS_CHIPS.map((c) => (
            <button
              key={c.key}
              type="button"
              className="cfg-chip"
              aria-pressed={statusChips.includes(c.key)}
              onClick={() => setStatusChips((v) => toggleIn(v, c.key))}
            >
              {c.label}
            </button>
          ))}
        </div>
        <div className="cfg-chip-group cfg-chip-group--grow">
          <span className="cfg-chip-label">供应商</span>
          <Select
            mode="multiple"
            allowClear
            value={providerFilters}
            onChange={(v) => setProviderFilters(v as string[])}
            style={{ minWidth: 200 }}
            aria-label="供应商筛选"
            placeholder="不限"
            maxTagCount="responsive"
            options={providerNames.map((name) => ({ value: name, label: name }))}
          />
        </div>
        <div className="cfg-chip-group" role="group" aria-label="视图切换">
          <span className="cfg-chip-label">视图</span>
          <Segmented
            value={grouped ? 'group' : 'flat'}
            onChange={(v) => setGrouped(String(v) === 'group')}
            options={[
              { label: '平铺', value: 'flat' },
              { label: '按供应商分组', value: 'group' },
            ]}
          />
        </div>
      </div>

      <div className="cfg-filters" role="group" aria-label="模型筛选">
        <div className="cfg-field">
          <label className="cfg-label" htmlFor="model-search">搜索</label>
          <Input
            id="model-search"
            allowClear
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索模型名 / 模型 ID / 供应商"
            aria-label="搜索模型"
            style={{ width: 260 }}
          />
        </div>
        {/* 已选条件回显：逐条可删，另有「清除全部」 */}
        <div className="cfg-active-filters" role="group" aria-label="已选筛选条件">
          {hasFilters ? (
            <>
              <span className="cfg-sub">已选：</span>
              {activeChips.map((c) => (
                <Tag
                  key={c.key}
                  closable
                  onClose={(e) => {
                    e.preventDefault()
                    c.onClose()
                  }}
                >
                  {c.label}
                </Tag>
              ))}
              <Button size="small" type="link" onClick={clearAllFilters}>
                清除全部
              </Button>
            </>
          ) : (
            <span className="cfg-sub">按类型、计费、状态、供应商任意组合筛选，条件会记住</span>
          )}
        </div>
      </div>
      </div>

      {/* 批量操作条：勾了行才出现 */}
      {selectedUids.length > 0 && (
        <div className="cfg-batch-bar" data-testid="models-batch-bar">
          <span className="cfg-batch-count">已选 {selectedUids.length} 个</span>
          <Space size={8}>
            <Button size="small" disabled={Boolean(batch?.running)} onClick={() => void runBatch(true)}>
              批量上架
            </Button>
            {/* 下架会让用户侧立刻看不到这些模型，误点代价比上架大，所以加一次确认；上架可回退，不打扰 */}
            <Popconfirm
              title={`把这 ${selectedUids.length} 个模型下架？`}
              description="下架后用户侧立刻选不到它们，需要时可以再批量上架恢复。"
              okText="下架"
              cancelText="取消"
              onConfirm={() => void runBatch(false)}
            >
              <Button size="small" disabled={Boolean(batch?.running)}>
                批量下架
              </Button>
            </Popconfirm>
            <Button
              size="small"
              type="text"
              disabled={Boolean(batch?.running)}
              onClick={() => {
                setSelectedUids([])
                setBatch(null)
              }}
            >
              取消选择
            </Button>
          </Space>
          {batch && (
            <span className="cfg-sub" data-testid="models-batch-progress">
              {batch.running ? '执行中' : '已完成'} {batch.done}/{batch.total}
            </span>
          )}
          {batch && batch.failures.length > 0 && (
            <Tooltip title={batch.failures.join('；')}>
              <span className="cfg-sub cfg-batch-fail">
                失败 {batch.failures.length} 个（悬停看原因）
              </span>
            </Tooltip>
          )}
        </div>
      )}

      {error ? (
        <ErrorState error={error} onRetry={() => void load()} />
      ) : grouped ? (
        <div className="cfg-groups" data-testid="models-grouped">
          {groups.length === 0 ? (
            <div className="cfg-note">
              {rows.length === 0 ? '还没有上架任何模型' : '没有匹配的模型'}
            </div>
          ) : (
            <Collapse
              defaultActiveKey={groups.map((g) => g.name)}
              items={groups.map((g) => {
                const pickedInGroup = g.items.filter((r) => selectedUids.includes(r.uid)).length
                return {
                  key: g.name,
                  label: (
                    <span className="cfg-group-title">
                      {g.name} · {g.items.length} 个模型 · 其中免费 {g.free} 个
                    </span>
                  ),
                  extra: (
                    <span
                      className="cfg-group-extra"
                      onClick={(e) => e.stopPropagation()}
                      role="presentation"
                    >
                      <Checkbox
                        aria-label={`本组全选：${g.name}`}
                        checked={pickedInGroup > 0 && pickedInGroup === g.items.length}
                        indeterminate={pickedInGroup > 0 && pickedInGroup < g.items.length}
                        onChange={(e) =>
                          setSelectedUids((cur) =>
                            e.target.checked
                              ? [...new Set([...cur, ...g.items.map((r) => r.uid)])]
                              : cur.filter((uid) => !g.items.some((r) => r.uid === uid)),
                          )
                        }
                      >
                        本组全选
                      </Checkbox>
                    </span>
                  ),
                  children: (
                    <Table<ModelRow>
                      rowKey="uid"
                      size="small"
                      loading={loading}
                      dataSource={g.items}
                      pagination={false}
                      rowSelection={rowSelection}
                      onRow={rowProps}
                      locale={{ emptyText: '没有匹配的模型' }}
                      scroll={{ x: 1290 }}
                      columns={modelColumns}
                    />
                  ),
                }
              })}
            />
          )}
        </div>
      ) : (
        <Table<ModelRow>
          rowKey="uid"
          size="small"
          loading={loading}
          dataSource={filtered}
          pagination={{
            pageSize,
            pageSizeOptions: PAGE_SIZES.map(String),
            showSizeChanger: true,
            onChange: (_page, size) => setPageSize(size),
          }}
          rowSelection={rowSelection}
          onRow={rowProps}
          locale={{
            /* 搜索没命中不能说成"还没有上架任何模型" */
            emptyText: rows.length === 0 ? '还没有上架任何模型' : '没有匹配的模型',
          }}
          // 宽表只在自己的容器里横向滚动，页面与筛选区不跟着动
          scroll={{ x: 1290 }}
          columns={modelColumns}
        />
      )}

      {/* 抽屉 portal 到 body：rootClassName + config-page 才能命中局部样式 */}
      <Drawer
        open={Boolean(editing)}
        onClose={closeDrawer}
        rootClassName="config-portal"
        width="min(560px, 94vw)"
        title={editing ? `模型详情 · ${editing.display_name}` : ''}
        footer={
          <div className="cfg-footer">
            <Button onClick={closeDrawer}>取消</Button>
            <Button type="primary" onClick={requestSave}>
              保存
            </Button>
          </div>
        }
      >
        {editing && draft && billing && (
          <div className="config-page">
            <section className="cfg-section">
              <h4 className="cfg-section-title">当前状态（只读）</h4>
              <div className="cfg-note" style={{ lineHeight: 1.8 }}>
                <div>模型 ID：<CodeText>{editing.id}</CodeText></div>
                <div>
                  供应商：{editing.provider_name ?? '—'} · 类型：
                  {KIND_LABEL[editing.kind] ?? editing.kind}
                </div>
                <div>当前计费：{billing.label}</div>
              </div>
              <Alert type="info" showIcon style={{ fontSize: 13 }} message={billing.detail} />
            </section>

            <section className="cfg-section">
              <h4 className="cfg-section-title">用户扣费</h4>
              <div className="cfg-grid">
                <Field label={rateLabel}>
                  <InputNumber
                    aria-label={rateLabel}
                    min={0}
                    max={10000}
                    value={draft.credit_rate}
                    onChange={(v) => setDraft({ ...draft, credit_rate: v })}
                    style={{ width: '100%' }}
                  />
                </Field>
                <Field label="免费通道">
                  <Switch
                    aria-label="免费通道"
                    checked={draft.is_free}
                    onChange={(v) =>
                      setDraft({
                        ...draft,
                        is_free: v,
                        // 打开免费通道时兜底成 1，避免把既有的 0/空值带上服务端
                        free_credit_rate: v ? Math.max(1, draft.free_credit_rate ?? 1) : draft.free_credit_rate,
                      })
                    }
                    checkedChildren="免费"
                    unCheckedChildren="付费"
                  />
                </Field>
                <Field label={draft.is_free ? '免费积分/次' : '免费积分/次（非免费通道时不可改）'}>
                  <InputNumber
                    aria-label="免费积分/次"
                    min={1}
                    max={10000}
                    // 置灰而不是清成 0：切回免费通道时还得有值，0 会被后端判非法
                    disabled={!draft.is_free}
                    value={draft.free_credit_rate}
                    onChange={(v) => setDraft({ ...draft, free_credit_rate: v })}
                    style={{ width: '100%' }}
                  />
                </Field>
              </div>
            </section>

            <section className="cfg-section">
              <h4 className="cfg-section-title">供应商成本</h4>
              {/* 成本口径按模型类型说清楚：按量文本确实参与结算，不能笼统写"只影响成本记录" */}
              <p className="cfg-note">{costHint}</p>
              <div className="cfg-grid">
                <Field label="供应商成本单位">
                  <Select
                    aria-label="供应商成本单位"
                    value={draft.cost_unit}
                    onChange={(v) => setDraft({ ...draft, cost_unit: v })}
                    options={UNIT_OPTIONS}
                    style={{ width: '100%' }}
                  />
                </Field>
                <Field label={`成本（输入，元${unitLabel(draft.cost_unit)}）`}>
                  <InputNumber
                    aria-label="供应商输入成本"
                    min={0}
                    step={0.01}
                    value={draft.cost_input}
                    onChange={(v) => setDraft({ ...draft, cost_input: v })}
                    style={{ width: '100%' }}
                  />
                </Field>
                <Field label={`成本（输出，元${unitLabel(draft.cost_unit)}）`}>
                  <InputNumber
                    aria-label="供应商输出成本"
                    min={0}
                    step={0.01}
                    value={draft.cost_output}
                    onChange={(v) => setDraft({ ...draft, cost_output: v })}
                    style={{ width: '100%' }}
                  />
                </Field>
                <Field label="毛利系数">
                  <InputNumber
                    aria-label="毛利系数"
                    min={0}
                    max={10}
                    step={0.1}
                    value={draft.margin}
                    onChange={(v) => setDraft({ ...draft, margin: v })}
                    style={{ width: '100%' }}
                  />
                </Field>
              </div>
            </section>

            <section className="cfg-section">
              <h4 className="cfg-section-title">生成参数（R90）</h4>
              <p className="cfg-note">
                客户端节点下拉里的比例 / 分辨率 / 时长档位。三项都留空 = 用通用兜底；
                上架时按模型名自动匹配过一次，这里可以修正。
              </p>
              <div className="cfg-grid">
                <Field label="比例（逗号分隔，如 16:9, 9:16）">
                  <Input
                    aria-label="比例档位"
                    value={draft.paramsRatios}
                    onChange={(e) => setDraft({ ...draft, paramsRatios: e.target.value })}
                    placeholder="1:1, 4:3, 16:9"
                  />
                </Field>
                <Field label={editing.kind === 'video' ? '分辨率（高度档，如 480, 720）' : '分辨率（长边档，如 1024, 1536）'}>
                  <Input
                    aria-label="分辨率档位"
                    value={draft.paramsResolutions}
                    onChange={(e) => setDraft({ ...draft, paramsResolutions: e.target.value })}
                    placeholder="1024, 1536"
                  />
                </Field>
                {editing.kind === 'video' && (
                  <Field label="时长秒数（如 5, 10）">
                    <Input
                      aria-label="时长档位"
                      value={draft.paramsDurations}
                      onChange={(e) => setDraft({ ...draft, paramsDurations: e.target.value })}
                      placeholder="5, 10"
                    />
                  </Field>
                )}
              </div>
            </section>

            <section className="cfg-section">
              <h4 className="cfg-section-title">上架状态</h4>
              <Field label="上架状态">
                <Switch
                  aria-label="上架状态"
                  checked={draft.enabled}
                  onChange={(v) => setDraft({ ...draft, enabled: v })}
                  checkedChildren="上架"
                  unCheckedChildren="停用"
                />
              </Field>
            </section>

            {notice && <Alert type="success" showIcon message={notice} style={{ fontSize: 13 }} />}
          </div>
        )}
      </Drawer>

      <Modal
        open={Boolean(pendingDiff)}
        title={`确认保存这 ${pendingDiff?.length ?? 0} 处改动？`}
        onCancel={() => setPendingDiff(null)}
        onOk={() => void doSave()}
        okText="确认保存"
        cancelText="取消"
        confirmLoading={saving}
        rootClassName="config-portal"
        width="min(560px, 94vw)"
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          确认后才生效，影响下一笔生成。同名模型的其它供应商记录不受影响。
        </Typography.Paragraph>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {pendingDiff?.map((c) => (
            <div
              key={c.field}
              style={{
                display: 'flex',
                alignItems: 'baseline',
                gap: 10,
                fontSize: 13,
                padding: '6px 10px',
                background: 'color-mix(in srgb, var(--text-primary, #f5f7fa) 3%, transparent)',
                borderRadius: 6,
              }}
            >
              <span style={{ minWidth: 120, color: 'var(--text-secondary)' }}>
                {/* 按量模型的这个字段是预扣，不是最终扣费 */}
                {c.field === 'credit_rate' && billing?.kind === 'paid-token' ? '预扣积分' : c.label}
              </span>
              <span className="diff-before">{fmtVal(c.before)}</span>
              <span style={{ color: 'var(--text-tertiary)' }}>→</span>
              <span className="diff-after">{fmtVal(c.after)}</span>
            </div>
          ))}
        </div>
      </Modal>

      <Modal
        open={adding}
        title="添加模型"
        onCancel={() => setAdding(false)}
        onOk={() => void submitNew()}
        okText="上架"
        cancelText="取消"
        rootClassName="config-portal"
        width="min(520px, 94vw)"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Field label="所属供应商">
            <Select
              aria-label="所属供应商"
              value={form.provider_id as string | undefined}
              onChange={(v) => setForm({ ...form, provider_id: v })}
              options={providers.map((p) => ({ value: p.id, label: `${p.name}（${p.adapter}）` }))}
              style={{ width: '100%' }}
            />
          </Field>
          <Field label="模型 ID（供应商侧的 ID）">
            <Input
              aria-label="模型 ID"
              value={form.id as string | undefined}
              onChange={(e) => setForm({ ...form, id: e.target.value })}
              placeholder="agnes-image-2.5-flash"
            />
          </Field>
          <Field label="显示名称">
            <Input
              aria-label="显示名称"
              value={form.display_name as string | undefined}
              onChange={(e) => setForm({ ...form, display_name: e.target.value })}
            />
          </Field>
          <Field label="类型">
            <Select
              aria-label="类型"
              value={(form.kind as string) ?? 'image'}
              onChange={(v) => setForm({ ...form, kind: v })}
              options={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))}
              style={{ width: '100%' }}
            />
          </Field>
          {((form.kind as string) ?? 'image') === 'image' ||
          ((form.kind as string) ?? 'image') === 'edit' ||
          ((form.kind as string) ?? 'image') === 'video' ? (
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
              上架时按模型名自动匹配可调参数（比例 / 分辨率{form.kind === 'video' ? ' / 时长' : ''}），
              客户端节点里的下拉直接用这些档位。
            </Typography.Paragraph>
          ) : null}
          <Field label="媒体操作（可选，留空 = 普通生成模型）">
            <Select
              aria-label="媒体操作"
              allowClear
              placeholder="选择媒体编辑能力，或留空"
              value={(form.media_operation as string | undefined) ?? undefined}
              onChange={(v) => setForm({ ...form, media_operation: v || undefined })}
              options={Object.entries(MEDIA_OPERATION_LABEL).map(([value, label]) => ({ value, label }))}
              style={{ width: '100%' }}
            />
          </Field>
          <Field label="每次扣多少积分">
            <InputNumber
              aria-label="新模型每次扣多少积分"
              min={0}
              value={(form.credit_rate as number) ?? 10}
              onChange={(v) => setForm({ ...form, credit_rate: v })}
              style={{ width: '100%' }}
            />
          </Field>
        </div>
      </Modal>

      <Modal
        open={importOpen}
        title="从供应商导入模型"
        onCancel={() => setImportOpen(false)}
        onOk={() => void doImport()}
        okText={`上架 ${selected.filter((id) => !candidates.find((c) => c.id === id)?.registered).length} 个`}
        cancelText="取消"
        rootClassName="config-portal"
        width="min(760px, 94vw)"
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          选一个供应商，系统会拉取它提供的全部模型，按模型名自动判断类型。勾选后上架；
          新上架的模型默认是付费通道，要改成免费请进详情抽屉。
        </Typography.Paragraph>
        <Select
          style={{ width: '100%', marginBottom: 12 }}
          placeholder="选择供应商"
          aria-label="导入供应商"
          value={importProvider || undefined}
          onChange={(v) => void loadCandidates(v)}
          options={providers.map((p) => ({ value: p.id, label: `${p.name}（${p.adapter}）` }))}
        />
        <Table<AvailableModel>
          rowKey="id"
          size="small"
          dataSource={candidates}
          pagination={{ pageSize: 10 }}
          scroll={{ x: 720 }}
          rowSelection={{
            selectedRowKeys: selected,
            onChange: (keys) => setSelected(keys as string[]),
            getCheckboxProps: (r) => ({ disabled: r.registered }),
          }}
          columns={[
            { title: '模型 ID', dataIndex: 'id', render: (v: string) => <CodeText>{v}</CodeText> },
            { title: '显示名', dataIndex: 'display_name', ellipsis: true },
            {
              title: '自动判断类型',
              dataIndex: 'kind',
              render: (k: string) => <Tag>{KIND_LABEL[k] ?? k}</Tag>,
            },
            {
              // R90：上架时按模型名自动填进 supported_params，客户端直接用这些档位
              title: '能力匹配',
              width: 220,
              ellipsis: { showTitle: false },
              render: (_, row) => {
                const summary = paramsSummary(row.supported_params)
                if (!summary) return <span style={{ color: 'var(--text-tertiary)' }}>—</span>
                return (
                  <Tooltip title={summary.full} placement="topLeft">
                    <span style={{ fontSize: 12 }}>{summary.text}</span>
                  </Tooltip>
                )
              },
            },
            { title: '建议扣费', dataIndex: 'credit_rate', width: 90 },
            {
              title: '状态',
              dataIndex: 'registered',
              width: 100,
              render: (v: boolean) => (v ? <Tag>已上架</Tag> : <Tag color="green">可上架</Tag>),
            },
          ]}
        />
      </Modal>

      <Modal
        open={catalogOpen}
        title="已上架模型目录"
        onCancel={() => setCatalogOpen(false)}
        footer={<Button onClick={() => setCatalogOpen(false)}>关闭</Button>}
        rootClassName="config-portal"
        width="min(720px, 94vw)"
      >
        {catalogError ? (
          <ErrorState error={catalogError} onRetry={() => void loadCatalog()} />
        ) : catalogLoading && !catalogData ? (
          <Typography.Paragraph type="secondary" style={{ fontSize: 13, marginBottom: 0 }}>
            正在加载已上架模型目录…
          </Typography.Paragraph>
        ) : !catalogData || catalogData.providers.length === 0 ? (
          <Typography.Paragraph type="secondary" style={{ fontSize: 13, marginBottom: 0 }}>
            暂无已上架模型
          </Typography.Paragraph>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {catalogData.providers.map((p) => (
              <div
                key={p.provider_id}
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-l1)',
                  background: 'var(--surface-panel)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                  <span style={{ fontWeight: 600 }}>{p.provider_name}</span>
                  <Tag>{p.adapter}</Tag>
                  <Tag color={p.enabled ? 'green' : undefined}>{p.enabled ? '启用' : '停用'}</Tag>
                </div>
                {p.registered.length === 0 ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    暂无已上架模型
                  </Typography.Text>
                ) : (
                  <Space size={[6, 6]} wrap>
                    {p.registered.map((modelId) => (
                      <Tag key={modelId}>
                        <CodeText>{modelId}</CodeText>
                      </Tag>
                    ))}
                  </Space>
                )}
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  )
}

function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
      <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{label}</span>
      {children}
      {hint && <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{hint}</span>}
    </label>
  )
}
