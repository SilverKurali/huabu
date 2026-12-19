import { beforeEach, describe, expect, it } from 'vitest'

import { clearSession, currentAccount, loadSession, saveRole, saveSession } from '../auth'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

describe('会话与提案凭据', () => {
  it('登录后 token/角色/账号一起存，登出一并清', () => {
    saveSession('tok', 'admin', 'root')
    expect(loadSession()).toEqual({ token: 'tok', role: 'admin', account: 'root' })
    expect(currentAccount()).toBe('root')

    clearSession()
    expect(loadSession()).toBeNull()
    expect(currentAccount()).toBe('')
  })

  it('登出会清空本标签页所有提案凭据，换账号后看不到别人的提案', () => {
    saveSession('tok', 'admin', 'root')
    sessionStorage.setItem('proposal:root:prop-1', 'secret')
    sessionStorage.setItem('huabu_admin_agent_last', 'prop-1')
    sessionStorage.setItem('unrelated', 'keep')

    clearSession()

    expect(sessionStorage.getItem('proposal:root:prop-1')).toBeNull()
    expect(sessionStorage.getItem('huabu_admin_agent_last')).toBeNull()
    // 只清提案相关，不误伤其它页面状态
    expect(sessionStorage.getItem('unrelated')).toBe('keep')
  })

  it('老会话没有角色时回填角色', () => {
    localStorage.setItem('huabu_admin_token', 'tok')
    saveRole('admin')
    expect(loadSession()?.role).toBe('admin')
  })
})
