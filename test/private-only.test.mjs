import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { isLanEnabled, startServer } from '../mac/server.mjs'

function createMocks({ hasOwner = true, owner = 'owner@example.invalid' } = {}) {
  const calls = {
    getKey: 0,
    ensureLanCert: 0,
    lanPairing: 0,
    createLanBridge: [],
    lanListen: [],
    pairing: 0,
    identifier: [],
    createBridge: [],
    bridgeListen: [],
    logs: []
  }

  const lanBridge = {
    listen(port, host) {
      calls.lanListen.push([port, host])
    }
  }

  const bridge = new EventEmitter()
  bridge.listen = (port, host) => {
    calls.bridgeListen.push([port, host])
  }

  const isLanOrTailscaleAddress = () => true
  const mockAccess = { kind: 'tailscale-access' }
  const mockLanAccess = { kind: 'lan-access' }
  const mockIdentify = () => 'phone-A'

  const deps = {
    dataDir: '/virtual/rayneo-data',
    defaultLanPort: 8788,
    isLanOrTailscaleAddress,
    getKey() {
      calls.getKey += 1
      return 'mock-hermes-key'
    },
    existsSync(filePath) {
      return hasOwner && filePath === '/virtual/rayneo-data/owner.json'
    },
    readFileSync(filePath) {
      assert.equal(filePath, '/virtual/rayneo-data/owner.json')
      return JSON.stringify({ owner })
    },
    pairing(dir) {
      assert.equal(dir, '/virtual/rayneo-data')
      calls.pairing += 1
      return mockAccess
    },
    lanPairing(dir) {
      assert.equal(dir, '/virtual/rayneo-data')
      calls.lanPairing += 1
      return mockLanAccess
    },
    identifier(value) {
      calls.identifier.push(value)
      return mockIdentify
    },
    ensureLanCert(dir) {
      assert.equal(dir, '/virtual/rayneo-data')
      calls.ensureLanCert += 1
      return { key: 'mock-tls-key', cert: 'mock-tls-cert' }
    },
    createLanBridge(options) {
      calls.createLanBridge.push(options)
      return lanBridge
    },
    createBridge(options) {
      calls.createBridge.push(options)
      return bridge
    },
    log(...args) {
      calls.logs.push(args)
    }
  }

  return { calls, deps, bridge, lanBridge, mockAccess, mockLanAccess, mockIdentify, isLanOrTailscaleAddress }
}

test('默认仅启动 127.0.0.1:8787 回环服务，不开启 LAN、不生成证书或 LAN 凭证', () => {
  const { calls, deps, bridge, mockAccess, mockIdentify } = createMocks()
  const result = startServer({ env: {}, deps })

  assert.equal(result.lanEnabled, false)
  assert.equal(result.lanBridge, null)
  assert.equal(result.bridge, bridge)
  assert.equal(calls.ensureLanCert, 0)
  assert.equal(calls.lanPairing, 0)
  assert.equal(calls.createLanBridge.length, 0)
  assert.deepEqual(calls.lanListen, [])
  assert.equal(calls.pairing, 1)
  assert.deepEqual(calls.identifier, ['owner@example.invalid'])
  assert.equal(calls.createBridge.length, 1)
  assert.deepEqual(calls.createBridge[0], {
    owner: 'owner@example.invalid',
    key: 'mock-hermes-key',
    access: mockAccess,
    identify: mockIdentify
  })
  assert.deepEqual(calls.bridgeListen, [[8787, '127.0.0.1']])

  // 验证原有回环阶段日志和远程请求不会触发 LAN 开启
  const res = new EventEmitter()
  res.statusCode = 200
  bridge.emit('request', { url: '/ready', headers: { 'x-enable-lan': '1' } }, res)
  res.emit('finish')
  assert.equal(calls.logs.length, 1)
  assert.equal(calls.logs[0][1], 'ts')
  assert.equal(calls.logs[0][2], 'ready')
  assert.equal(calls.logs[0][3], 200)
  assert.equal(calls.ensureLanCert, 0)
  assert.equal(calls.createLanBridge.length, 0)
})

test('未设置或未知/非精确值的 RAYNEO_ENABLE_LAN 均不可开启 LAN', () => {
  const disallowed = [undefined, '', '0', 'false', 'true', 'yes', 'on', 'lan', '2', ' 1', '1 ', 'TRUE', 1]
  for (const value of disallowed) {
    assert.equal(isLanEnabled({ RAYNEO_ENABLE_LAN: value }), false, `unexpectedly enabled for ${String(value)}`)
  }

  const { calls, deps } = createMocks()
  const result = startServer({ env: { RAYNEO_ENABLE_LAN: 'true', RAYNEO_WSS_LAN_ONLY: '1' }, deps })
  assert.equal(result.lanEnabled, false)
  assert.equal(result.lanBridge, null)
  assert.equal(calls.ensureLanCert, 0)
  assert.equal(calls.lanPairing, 0)
  assert.equal(calls.createLanBridge.length, 0)
  assert.deepEqual(calls.bridgeListen, [[8787, '127.0.0.1']])
})

test('仅当本机管理员显式设置 RAYNEO_ENABLE_LAN=1 时才启动 LAN 逻辑并保留原有配置项', () => {
  assert.equal(isLanEnabled({ RAYNEO_ENABLE_LAN: '1' }), true)

  const { calls, deps, bridge, lanBridge, mockLanAccess, isLanOrTailscaleAddress } = createMocks()
  const result = startServer({
    env: { RAYNEO_ENABLE_LAN: '1', RAYNEO_LAN_PORT: '9888', RAYNEO_WSS_LAN_ONLY: '1' },
    deps
  })

  assert.equal(result.lanEnabled, true)
  assert.equal(result.lanBridge, lanBridge)
  assert.equal(result.bridge, bridge)
  assert.equal(calls.ensureLanCert, 1)
  assert.equal(calls.lanPairing, 1)
  assert.equal(calls.createLanBridge.length, 1)
  assert.equal(calls.createLanBridge[0].key, 'mock-hermes-key')
  assert.equal(calls.createLanBridge[0].tlsKey, 'mock-tls-key')
  assert.equal(calls.createLanBridge[0].cert, 'mock-tls-cert')
  assert.equal(calls.createLanBridge[0].lanAccess, mockLanAccess)
  assert.equal(calls.createLanBridge[0].allowAddress, isLanOrTailscaleAddress)
  assert.deepEqual(calls.lanListen, [[9888, '0.0.0.0']])
  assert.deepEqual(calls.bridgeListen, [[8787, '127.0.0.1']])
})

test('默认模式下缺少 owner.json 时不开启任何监听也不生成凭证', () => {
  const { calls, deps } = createMocks({ hasOwner: false })
  const result = startServer({ env: {}, deps })

  assert.equal(result.lanEnabled, false)
  assert.equal(result.lanBridge, null)
  assert.equal(result.bridge, null)
  assert.equal(calls.ensureLanCert, 0)
  assert.equal(calls.lanPairing, 0)
  assert.equal(calls.createLanBridge.length, 0)
  assert.equal(calls.createBridge.length, 0)
  assert.deepEqual(calls.lanListen, [])
  assert.deepEqual(calls.bridgeListen, [])
})
