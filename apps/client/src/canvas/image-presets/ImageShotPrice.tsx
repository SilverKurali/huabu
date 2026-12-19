import type { ShotEstimate } from './imageShotCost'

import './ImageShotPrice.css'

/**
 * 「这一步大概花多少」的报价块（拍摄参数 / 局部重绘共用）。
 *
 * 三行固定结构：合计（点下去要花多少）→ 单价与通道（按什么算的）→ 口径说明。
 * 通道有非阻塞提醒时（免费额度用完走半价兜底）用 `role="status"` 显示：
 * 用户必须知道"这一下扣的是付费积分"，但这条不该拦住提交。
 * 余额不够时用 `role="alert"` 显示拦截原因（按钮同时在调用方置灰）。
 */
export function ImageShotPrice(props: { estimate: ShotEstimate | null; testIdPrefix: string }) {
  const { estimate, testIdPrefix } = props
  if (!estimate) {
    return (
      <div className="shot-price" data-testid={`${testIdPrefix}-price`}>
        <div className="shot-price__line">
          <span className="shot-price__label">这一步预计消耗</span>
          <span className="shot-price__amount">没有可用的图片模型，无法报价</span>
        </div>
      </div>
    )
  }
  return (
    <div className="shot-price" data-testid={`${testIdPrefix}-price`}>
      <div className="shot-price__line">
        <span className="shot-price__label">这一步预计消耗</span>
        <span className="shot-price__amount" data-testid={`${testIdPrefix}-price-total`}>
          {estimate.totalLabel}
        </span>
      </div>
      <div className="shot-price__meta" data-testid={`${testIdPrefix}-price-channel`}>
        单价 {estimate.unitLabel} · 通道 {estimate.channelLabel}
      </div>
      <div className="shot-price__detail">{estimate.detail}</div>
      {estimate.notice && (
        <div className="shot-price__notice" role="status" data-testid={`${testIdPrefix}-cost-notice`}>
          {estimate.notice}
        </div>
      )}
      {estimate.blockedMessage && (
        <div className="shot-price__blocked" role="alert" data-testid={`${testIdPrefix}-cost-blocked`}>
          {estimate.blockedMessage}
        </div>
      )}
    </div>
  )
}
