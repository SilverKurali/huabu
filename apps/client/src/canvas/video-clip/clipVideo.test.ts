import { describe, expect, it } from 'vitest'

import { shiftClipSelection } from './clipVideo'

describe('shiftClipSelection', () => {
  it('整体平移选区，长度不变', () => {
    expect(shiftClipSelection(2, 5, 10, 1)).toEqual({ start: 3, end: 6 })
  })

  it('左移不越界（clamp 到 0）', () => {
    expect(shiftClipSelection(1, 3, 10, -5)).toEqual({ start: 0, end: 2 })
  })

  it('右移不越界（clamp 到 duration）', () => {
    expect(shiftClipSelection(7, 9, 10, 5)).toEqual({ start: 8, end: 10 })
  })
})
