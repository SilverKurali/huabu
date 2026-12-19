/**
 * 工作台资源登记表：版本、来源、许可、体积、校验和。
 *
 * 这些值是 **固定** 的（pin），与 apps/client/public/studios/VENDOR.json 和
 * integrations/studios/manifest.json 保持一致。升级版本必须三处一起改，
 * 并由 integrations/studios/fetch-vendor.mjs --verify 校验真实文件。
 */
import type { StudioKind } from '@/studios/types'

export interface StudioResourcePin {
  kind: StudioKind
  /** 产品名（上游原名，用于署名；品牌商标不进我们的品牌） */
  product: string
  /** 我们界面里的模块名 */
  displayName: string
  upstream: string
  version: string
  tag: string
  /** tag 指向的 commit（用来锁定"读了哪个源码版本"） */
  commit: string
  license: string
  licenseFiles: string[]
  /** 官方发行包文件名与 sha256（来自上游 release 的 SHA256SUMS.txt） */
  releaseAsset: string
  releaseSha256: string
  /** 发行包解包后的字节数（本机实测） */
  installedBytes: number
  /** 我们自己的入口页（相对 public/studios） */
  entry: string
  /** 上游自带的入口页（原样保留，可独立打开对照） */
  upstreamEntry: string
  /** 上游 Web 版文档 */
  docs: string
  /** 项目官网（上游官方站点） */
  website: string
  /** 问题反馈入口 */
  issues: string
  /** 上游 Web 版的已知限制（原样展示） */
  limitations: string[]
  /**
   * true = 随应用一起发布的本仓库自建工作台（不是外部下载的资源包）。
   * 宿主据此换文案：不展示 sha256 / 发行包体积 / 上游官网与 issues。
   */
  bundled?: boolean
}

export const STUDIO_RESOURCES: Record<StudioKind, StudioResourcePin> = {
  photo: {
    kind: 'photo',
    product: 'PhotoCraft',
    displayName: '图像编辑台',
    upstream: 'storytold/photocraft',
    version: '0.17.0',
    tag: 'v0.17.0',
    commit: 'b8c3f3aa8e2918032cadc0e042664414a03be333',
    license: 'MIT OR Apache-2.0',
    licenseFiles: ['LICENSE-MIT', 'LICENSE-APACHE', 'NOTICE', 'ATTRIBUTION.md'],
    releaseAsset: 'photocraft-web-0.17.0.zip',
    releaseSha256: '9dbc979e138e83136d5958acd0cf7d1832aeae5095409eb4691dca577db5fc99',
    installedBytes: 13_253_507,
    entry: 'studios/photocraft/studio.html',
    upstreamEntry: 'studios/photocraft/index.html',
    docs: 'https://github.com/storytold/photocraft/blob/main/packaging/web/README.md',
    website: 'https://getartcraft.com/apps/photocraft',
    issues: 'https://github.com/storytold/photocraft/issues',
    limitations: [
      '上游 Web 版没有控制/命令 API：无法从外部点它的菜单或调用工具，编辑动作必须由用户在画布上完成。',
      '打开文件走浏览器文件选择器 / 拖放；本集成用受控的合成 drop 事件投递素材，若编辑器未接收需用 File › Open 手动打开。',
      '保存与导出是浏览器下载；本集成捕获 createObjectURL 产生的 Blob 来回存，未捕获到的下载仍会正常落盘。',
      '偏好设置存在 iframe 自己的 localStorage，隐私模式下可能每次回到默认值（界面语言另有本项目的记忆键）。',
      '界面默认简体中文；字形覆盖为「全部界面译文 + GB2312 常用字」，超纲生僻字会显示为缺字方框（macOS 专用提示里的 ⌥ 符号同样缺字）。',
    ],
  },
  film: {
    kind: 'film',
    product: 'FilmCraft',
    displayName: '视频剪辑台',
    upstream: 'storytold/filmcraft',
    version: '0.14.0',
    tag: 'v0.14.0',
    commit: 'a2d8e9ce269aba9c399e36262522e11456df6fbf',
    license: 'MIT OR Apache-2.0',
    licenseFiles: ['LICENSE-MIT', 'LICENSE-APACHE', 'NOTICE'],
    releaseAsset: 'filmcraft-web-0.14.0.zip',
    releaseSha256: '58140e222600c3fbb8ab5fdb94b95abf31cf13d2ad057182b7a6b64843a7a330',
    installedBytes: 45_386_758,
    entry: 'studios/filmcraft/studio.html',
    upstreamEntry: 'studios/filmcraft/index.html',
    docs: 'https://github.com/storytold/filmcraft/blob/main/docs/web.md',
    website: 'https://getartcraft.com/apps/filmcraft',
    issues: 'https://github.com/storytold/filmcraft/issues',
    limitations: [
      '单线程 wasm：渲染/解码/导出都在 UI 线程上分时推进，导出 1080p 长片段会明显慢于桌面版。',
      '需要线程的命令（渲染预览、代理、遮罩跟踪等）在 Web 版直接报错。',
      '导出写入的是页面虚拟文件表，靠本集成读取字节回存；未回存的导出只存在内存里，刷新即丢。',
      '崩溃恢复写 OPFS，与本项目素材库互不相干。',
      '界面默认简体中文（派生构建内嵌中文字面）；字形覆盖为「全部界面译文 + GB2312 常用字」，超纲生僻字会缺字。',
    ],
  },
  /**
   * 3D 导演台：本仓库自建，随应用一起发布。
   * 没有发行包、没有 sha256、没有上游仓库 —— 这些字段留空，靠 `bundled` 让宿主换文案。
   */
  director3d: {
    kind: 'director3d',
    product: 'huabu director3d',
    displayName: '3D 导演台',
    upstream: '本仓库自建（参考 Toonflow-app director3dNode）',
    version: '0.1.0',
    tag: 'in-repo',
    commit: '',
    license: '私有（本仓库）',
    licenseFiles: [],
    releaseAsset: '',
    releaseSha256: '',
    installedBytes: 0,
    entry: 'studios/director3d/studio.html',
    upstreamEntry: '',
    docs: '',
    website: '',
    issues: '',
    limitations: [
      '一个人偶：多主体对戏与角色模型替换还没做（多机位已可用，一屏可出四张）。',
      '姿势是「预设 + 拖关节」：五个预设加两个自由度的关节拖动，没有四元数级精细摆姿。',
      '运镜只能预演三帧：有十个预设与关键帧数据，但没有播放头、实时播放、时间轴编辑器与视频导出；人偶没有关节动画。',
      '场景是本机临时保存：只在这台机器的这个浏览器里，换机器 / 清站点数据 / 换浏览器就没了；页内可撤销，但不随画布存进服务器。',
      '道具只有地面网格与方块地标，没有家具/布景模型。',
      '拖动灵敏度没在真机校准：嫌快改小 ORBIT_DEG_PER_PIXEL（0.25），嫌慢改大（1）；拖关节同理改 JOINT_DRAG_DEG_PER_PIXEL。',
    ],
    bundled: true,
  },
}

export function studioResource(kind: StudioKind): StudioResourcePin {
  return STUDIO_RESOURCES[kind]
}

/** 每套资源的体积（供宿主 UI 与验收报告展示）。 */
export function installedSizeLabel(kind: StudioKind): string {
  const bytes = STUDIO_RESOURCES[kind].installedBytes
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
