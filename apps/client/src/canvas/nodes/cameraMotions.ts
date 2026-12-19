/**
 * 视频运镜预设：把常用镜头运动固化成提示词片段。
 *
 * 只做纯定义（对标 LibTV 的 camera-motion），不碰 store、不发请求。
 * 选运镜时把 hint 追加到视频节点的 prompt 末尾，由模型理解生成。
 */

export interface CameraMotion {
  id: string
  label: string
  hint: string
}

export const CAMERA_MOTIONS: readonly CameraMotion[] = [
  { id: 'push-in', label: '推近', hint: '镜头缓慢推近，聚焦主体，景别收紧' },
  { id: 'pull-back', label: '拉远', hint: '镜头缓慢拉远，展现全景与空间关系' },
  { id: 'pan-left', label: '左摇', hint: '镜头向左平稳横移，带出左侧场景' },
  { id: 'pan-right', label: '右摇', hint: '镜头向右平稳横移，带出右侧场景' },
  { id: 'tilt-up', label: '上摇', hint: '镜头向上平稳移动，展现高处或仰视主体' },
  { id: 'tilt-down', label: '下摇', hint: '镜头向下平稳移动，展现低处或俯视主体' },
  { id: 'follow', label: '跟随', hint: '镜头跟随主体移动，保持主体在画面中' },
  { id: 'orbit', label: '环绕', hint: '镜头环绕主体旋转，多角度展现主体' },
  { id: 'crane', label: '升降', hint: '镜头垂直升降，改变俯仰视角' },
  { id: 'handheld', label: '手持', hint: '轻微手持晃动，增强纪实感与临场感' },
]
