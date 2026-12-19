export interface TourStep {
  /** 目标元素的选择器；留空表示居中卡片（无高亮） */
  target?: string
  title: string
  body: string
  /** 目标元素暂未出现在画布上时（例如空画布）的上下文说明 */
  emptyHint?: string
  /** 卡片相对目标的位置 */
  placement?: 'top' | 'bottom' | 'left' | 'right' | 'center'
  /** 高亮光圈形状，默认圆角矩形；连接点等小圆点用 circle */
  spotlightShape?: 'rect' | 'circle'
  /** 高亮光圈相对目标元素的留白像素，默认 8 */
  spotlightPadding?: number
}

/**
 * 新手引导步骤写死在客户端里 —— 它描述的是界面本身（按钮在哪、怎么连），
 * 界面随客户端版本走，引导就该跟着版本走，不该由服务端下发。
 */
export const TOUR_STEPS: TourStep[] = [
  {
    title: '欢迎来到画布',
    body: '这里用「节点」来生产内容：每个节点是一步，连起来就是一条流水线。\n下面用 30 秒带你走一遍。',
    placement: 'center',
  },
  {
    target: '[data-tour="dock-add"]',
    title: '第一步：添加节点',
    body: '点这里选节点类型。\n文本写剧本、图片出图、音频配音。',
    placement: 'top',
  },
  {
    target: '[data-tour="node-card"]',
    title: '第二步：先点「开始编辑」',
    body: '节点右上角点「开始编辑」，写下你要什么；展开后右侧下拉选模型。\n模型名后面的数字是这次生成扣多少积分。',
    emptyHint: '当前画布还没有节点：先从底部「添加」放一个节点，就能看到右上角的「开始编辑」。',
    placement: 'right',
  },
  {
    target: '[data-tour="node-connect"]',
    title: '第三步：连线传递',
    body: '拖这个圆点到另一个节点，下游就能拿到上游的图。\n比如把图片节点连给文本节点，让它「看懂这张图」。',
    emptyHint: '当前画布还没有节点：放上两个节点后，把右侧圆点拖到另一节点左侧就能连线。',
    placement: 'right',
    spotlightShape: 'circle',
    spotlightPadding: 12,
  },
  {
    target: '[data-tour="topbar-credits"]',
    title: '第四步：积分与充值',
    body: '每次生成扣积分，点这里的数字可以充值。\n余额不够时生成会被拦下。',
    placement: 'bottom',
  },
  {
    title: '开始创作',
    body: '就这些。随便试，画布会自动保存。\n忘了怎么用？顶栏「账户」菜单里可以再看一次引导；也可以点顶栏「？」或在「添加」菜单里打开「30 秒图解」，一看就懂每种节点怎么连。',
    placement: 'center',
  },
]

const DONE_KEY = 'huabu_onboarding_done'

export function hasSeenOnboarding(): boolean {
  return localStorage.getItem(DONE_KEY) === '1'
}

export function markOnboardingSeen(): void {
  localStorage.setItem(DONE_KEY, '1')
}

export function resetOnboarding(): void {
  localStorage.removeItem(DONE_KEY)
}
