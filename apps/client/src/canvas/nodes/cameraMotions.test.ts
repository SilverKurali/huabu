import { describe, expect, it } from 'vitest'

import { CAMERA_MOTIONS } from './cameraMotions'

describe('视频运镜预设', () => {
  it('10 个预设齐全且字段完整', () => {
    expect(CAMERA_MOTIONS).toHaveLength(10)
    for (const motion of CAMERA_MOTIONS) {
      expect(motion.id).toBeTruthy()
      expect(motion.label).toBeTruthy()
      expect(motion.hint).toBeTruthy()
    }
  })

  it('id 唯一', () => {
    const ids = CAMERA_MOTIONS.map((m) => m.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
