'use strict'
// 导航策略：生产只认 app://huabu；开发模式额外放行显式白名单 origin（vite），
// 但不因为 isDev 就允许任意 http。外链只放行 http(s) 交系统浏览器。
const test = require('node:test')
const assert = require('node:assert/strict')

const { classifyNavigation, classifyNewWindow, isTrustedAppFrameUrl, originOf } = require('./navigation.cjs')

const DEV = ['http://localhost:5173', 'http://127.0.0.1:5173']

test('内部导航放行', () => {
  assert.equal(classifyNavigation('app://huabu/index.html'), 'allow')
  assert.equal(classifyNavigation('app://huabu/studios/filmcraft/studio.html'), 'allow')
})

test('生产模式：外部/危险 scheme 一律阻止', () => {
  for (const url of [
    'app://evil/index.html',
    'https://example.com/',
    'http://localhost:5173/studios/photocraft/studio.html',
    'http://127.0.0.1:5173/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'blob:app://huabu/abc',
    'about:blank',
  ]) {
    assert.equal(classifyNavigation(url), 'block', url)
  }
})

test('开发模式：只额外放行显式白名单 origin', () => {
  assert.equal(classifyNavigation('http://localhost:5173/', { devOrigins: DEV }), 'allow')
  assert.equal(classifyNavigation('http://127.0.0.1:5173/studios/filmcraft/studio.html', { devOrigins: DEV }), 'allow')
  // 任意 http 仍然阻止：内网地址、别的端口都不在白名单里
  assert.equal(classifyNavigation('http://192.168.1.10/', { devOrigins: DEV }), 'block')
  assert.equal(classifyNavigation('http://localhost:8000/', { devOrigins: DEV }), 'block')
  assert.equal(classifyNavigation('https://localhost:5173/', { devOrigins: DEV }), 'block')
  // 白名单不能靠前缀混进来
  assert.equal(classifyNavigation('http://localhost:5173.evil.com/', { devOrigins: DEV }), 'block')
})

test('新窗口：http(s) 走系统浏览器，其余拒绝', () => {
  assert.equal(classifyNewWindow('https://example.com/a'), 'external')
  assert.equal(classifyNewWindow('http://127.0.0.1:8000/'), 'external')
  for (const url of ['app://huabu/index.html', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', '']) {
    assert.equal(classifyNewWindow(url), 'block', url)
  }
})

test('可信主框架判定只看 app://huabu', () => {
  assert.equal(isTrustedAppFrameUrl('app://huabu/index.html'), true)
  assert.equal(isTrustedAppFrameUrl('http://localhost:5173/'), false)
  assert.equal(isTrustedAppFrameUrl('app://evil/index.html'), false)
  assert.equal(isTrustedAppFrameUrl(''), false)
  assert.equal(isTrustedAppFrameUrl(undefined), false)
})

test('origin 提取：非特殊 scheme 返回 null', () => {
  assert.equal(originOf('http://localhost:5173/x'), 'http://localhost:5173')
  assert.equal(originOf('app://huabu/index.html'), null)
  assert.equal(originOf('not a url'), null)
})
