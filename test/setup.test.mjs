import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apiSettings } from '../mac/hermes.mjs'
import { parseEnv } from 'node:util'

test('首次接入只新增回环设置，重复运行沿用密钥，不覆盖冲突设置', () => {
  const previous = 'FOO="value"\n# API_SERVER_ENABLED=false'
  const updated = apiSettings(previous)
  assert.ok(updated.startsWith(previous + '\n'))
  const env = parseEnv(updated)
  assert.equal(env.API_SERVER_HOST, '127.0.0.1')
  assert.equal(env.API_SERVER_PORT, '8642')
  assert.equal(env.API_SERVER_ENABLED, 'true')
  assert.match(env.API_SERVER_KEY, /^[a-f0-9]{64}$/)
  assert.equal(apiSettings(updated), updated)
  assert.throws(() => apiSettings('API_SERVER_HOST=0.0.0.0'))
  assert.throws(() => apiSettings('API_SERVER_KEY=weak'))
})
