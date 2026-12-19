import { Typography } from 'antd'

import { formatBuildDetail, formatBuildShortAdmin, type BuildInfo } from '../build'

/**
 * 头部右侧的构建身份短标记。
 *
 * 只占一行 11px 文本：宽屏不动布局，窄屏被省略号吃掉；完整四字段放在 title 里，
 * 排查"这台机器跑的是不是新后台"时悬停即可。构建值由调用方传入 ——
 * 组件本身不读全局状态，测试才能用受控 props 覆盖未知/脏构建的分支。
 */
export function BuildTag({ build }: { build: BuildInfo }) {
  return (
    <Typography.Text
      type="secondary"
      title={formatBuildDetail(build)}
      style={{
        fontSize: 11,
        whiteSpace: 'nowrap',
        maxWidth: 240,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      }}
    >
      {formatBuildShortAdmin(build)}
    </Typography.Text>
  )
}
