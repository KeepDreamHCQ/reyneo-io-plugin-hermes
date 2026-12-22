import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderUnit, service } from '../mac/manage-linux.mjs'

test('systemd 单元包含常驻重启、日志与直连开关', () => {
  const unit = renderUnit({
    nodePath: '/usr/bin/node',
    serverPath: '/home/u/rayneo-hermes/mac/server.mjs',
    workDir: '/home/u/rayneo-hermes',
    logPath: '/home/u/.local/share/RayNeoHermes/error.log'
  })
  assert.equal(service, 'rayneo-hermes-bridge.service')
  assert.match(unit, /^\[Unit\]/)
  assert.match(unit, /After=network-online\.target hermes-gateway\.service/)
  assert.match(unit, /ExecStart=\/usr\/bin\/node \/home\/u\/rayneo-hermes\/mac\/server\.mjs/)
  assert.match(unit, /WorkingDirectory=\/home\/u\/rayneo-hermes/)
  assert.match(unit, /Environment=RAYNEO_ENABLE_LAN=1/)
  assert.match(unit, /Environment=RAYNEO_WSS_LAN_ONLY=1/)
  assert.match(unit, /Restart=always/)
  assert.match(unit, /StandardError=append:\/home\/u\/\.local\/share\/RayNeoHermes\/error\.log/)
  assert.match(unit, /WantedBy=default\.target/)
  // 默认端口不写进单元，避免与 RAYNEO_LAN_PORT 默认值重复
  assert.doesNotMatch(unit, /RAYNEO_LAN_PORT/)
})

test('自定义端口与关闭私网限制时单元随之变化', () => {
  const unit = renderUnit({
    nodePath: '/usr/bin/node',
    serverPath: '/srv/server.mjs',
    workDir: '/srv',
    logPath: '/tmp/error.log',
    port: 9788,
    lanOnly: false
  })
  assert.match(unit, /LAN WSS 9788/)
  assert.match(unit, /Environment=RAYNEO_LAN_PORT=9788/)
  assert.doesNotMatch(unit, /RAYNEO_WSS_LAN_ONLY/)
})
