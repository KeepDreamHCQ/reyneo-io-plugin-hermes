import { appendFileSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'

const home = join(homedir(), '.hermes')
const file = join(home, '.env')
function configuredPort() {
  try {
    const env = parseEnv(readFileSync(file, 'utf8'))
    const port = Number(env.API_SERVER_PORT)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 8642
  } catch { return 8642 }
}
export const api = 'http://127.0.0.1:' + configuredPort() + '/v1'

export function apiSettings(previous) {
  const env = parseEnv(previous)
  const fields = { API_SERVER_ENABLED: 'true', API_SERVER_HOST: '127.0.0.1', API_SERVER_PORT: '8642' }
  const add = []
  for (const [name, value] of Object.entries(fields)) {
    if (env[name] === undefined) add.push(name + '=' + value)
    else if (env[name] !== value) throw new Error('已有 ' + name + ' 设置冲突，未覆盖')
  }
  if (env.API_SERVER_KEY === undefined) add.push('API_SERVER_KEY=' + randomBytes(32).toString('hex'))
  else if (env.API_SERVER_KEY.length < 32) throw new Error('已有 Hermes 密钥过短，未覆盖')
  if (!add.length) return previous
  return previous + '\n# RayNeo Hermes · local API\n' + add.join('\n') + '\n'
}

export function getKey() {
  const key = parseEnv(readFileSync(file, 'utf8')).API_SERVER_KEY
  if (!key || key.length < 32) throw new Error('Hermes API 尚未配置')
  return key
}

export async function isReady(key) {
  try {
    const result = await fetch(api + '/capabilities', {
      headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(3500), redirect: 'error'
    })
    const caps = await result.json()
    return Boolean(result.ok && caps.auth?.required && caps.features?.run_submission &&
      caps.features?.runs_idempotency?.supported && caps.features.runs_idempotency.durable)
  } catch { return false }
}

export async function ensureHermes() {
  if (statSync(file).mode & 0o077) throw new Error('请先将 ~/.hermes/.env 权限设为 600')
  if (process.platform !== 'darwin') {
    // Linux：Hermes 网关由 systemd 管理，本服务只校验 Runs API 可达，不写入 .env、不重启网关。
    if (await isReady(getKey())) return
    throw new Error('Hermes Runs API 未就绪：确认 hermes-gateway 正在运行且 API 监听在 ' + api)
  }
  const before = readFileSync(file, 'utf8')
  const after = apiSettings(before)
  if (before === after && await isReady(getKey())) return
  const state = JSON.parse(readFileSync(join(home, 'gateway_state.json'), 'utf8'))
  if (state.gateway_state !== 'running' || state.active_agents !== 0 || state.active_work) {
    throw new Error('等待 Hermes 网关运行且空闲后再启动，未重启网关')
  }
  const port = spawnSync('/usr/sbin/lsof', ['-nP', '-iTCP:8642', '-sTCP:LISTEN'])
  if (port.status !== 1) throw new Error('本机 8642 端口已占用或无法检查，未重启网关')
  if (readFileSync(file, 'utf8') !== before) throw new Error('Hermes 配置发生变化，请重试')
  if (after !== before) appendFileSync(file, after.slice(before.length))
  const child = spawnSync(join(homedir(), '.local/bin/hermes'), ['gateway', 'restart', '--detach'],
    { stdio: 'ignore', timeout: 90000 })
  if (child.status !== 0) throw new Error('Hermes 未完成重启。请在网关空闲时重试')
  const key = getKey()
  for (let i = 0; i < 50; i++) {
    if (await isReady(key)) return
    await wait(1000)
  }
  throw new Error('Hermes API 尚未就绪，请检查 hermes gateway status')
}

if (import.meta.main) {
  await ensureHermes()
  console.log('Hermes Runs API 已就绪')
}
