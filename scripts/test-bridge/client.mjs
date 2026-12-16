// Drives the "OctoShell Test" build through its test bridge. Ported from octoshell-run/fix/bridge.mjs.
// Importing this file has no side effects. Only launch() starts the app, and only from a clean env.
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'

const HOME = os.homedir()
const RUN = process.env.OCTO_RUN_DIR || path.join(HOME, 'Library/Caches/octoshell-run')
const TARGET = process.env.CARGO_TARGET_DIR || path.join(HOME, 'Library/Caches/octoshell-run/target')
export const APP = path.join(RUN, 'app/OctoShell Test.app')
export const BUILT = path.join(TARGET, 'debug/bundle/macos/OctoShell Test.app')
const EP = path.join(HOME, 'Library/Caches/OctoShell-com.octoshell.test/test-bridge.json')
export const SANDBOX = path.join(HOME, 'Library/Caches/octoshell-run/sandbox/fix')
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** When launch() last spawned the app (ms epoch), so callers can time from spawn. */
export const launchInfo = { spawnedAt: 0 }

export async function call(op, args = {}, { retryMs = 30000 } = {}) {
  const t0 = Date.now()
  for (;;) {
    let ep
    try { ep = JSON.parse(fs.readFileSync(EP, 'utf8')) } catch { ep = null }
    if (ep) {
      const res = await new Promise((resolve) => {
        const s = net.connect(ep.port, '127.0.0.1')
        let buf = ''
        s.on('connect', () => s.write(JSON.stringify({ token: ep.token, op, args }) + '\n'))
        s.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { s.destroy(); resolve(JSON.parse(buf.slice(0, i))) } })
        s.on('error', (e) => resolve({ ok: false, error: String(e) }))
      })
      if (res.ok !== false || !/not ready|ECONNREFUSED/.test(res.error || '') || Date.now() - t0 > retryMs) return res
    } else if (Date.now() - t0 > retryMs) return { ok: false, error: 'no endpoint' }
    await sleep(500)
  }
}
export async function must(op, args) { const r = await call(op, args); if (r.ok === false) throw new Error(`${op} ${JSON.stringify(args)}: ${r.error}`); return r }

const APP_BIN_DIR = `${APP}/Contents/MacOS/`
function running() { try { execFileSync('pgrep', ['-f', APP_BIN_DIR], { stdio: 'ignore' }); return true } catch { return false } }

export function kill() { try { execFileSync('pkill', ['-f', APP_BIN_DIR]) } catch {} }

/** Ask the app to quit, then wait up to 10 s for its process to go. Throws if it stays. */
export async function quit() {
  try { execFileSync('osascript', ['-e', 'quit app "OctoShell Test"'], { stdio: 'ignore' }) } catch {}
  const t0 = Date.now()
  while (running()) {
    if (Date.now() - t0 > 10000) throw new Error('OctoShell Test did not quit within 10 s')
    await sleep(250)
  }
}

/** Poll the bridge's `state` until `fn(state)` is truthy; returns that state. */
export async function waitState(fn, ms = 30000) {
  const t0 = Date.now()
  for (;;) {
    const s = await call('state', {})
    if (s.ok !== false && (await fn(s))) return s
    if (Date.now() - t0 > ms) throw new Error(`waitState timed out after ${ms} ms`)
    await sleep(300)
  }
}

function exe(app) { const d = path.join(app, 'Contents/MacOS'); return path.join(d, fs.readdirSync(d)[0]) }
/** True when the built bundle's binary is newer than the copy's (or the copy is missing). */
function copyIsStale() {
  try { return fs.statSync(exe(BUILT)).mtimeMs > fs.statSync(exe(APP)).mtimeMs } catch { return !fs.existsSync(APP) }
}

/** `beforeSpawn` runs right before the app starts and may throw to stop the launch (the
 *  in-app scripts' idle guard uses it, so no window opens once the person is back). */
export async function launch({ fresh = true, copy = false, beforeSpawn } = {}) {
  kill(); await sleep(1500)
  const L = path.join(HOME, 'Library')
  if (fresh) {
    for (const d of [path.join(L, 'Application Support/com.octoshell.test'), path.join(L, 'Caches/com.octoshell.test'), path.join(L, 'WebKit/com.octoshell.test'), path.join(os.tmpdir(), 'com.octoshell.test'), path.join(os.tmpdir(), 'octoshell-com.octoshell.test')]) fs.rmSync(d, { recursive: true, force: true })
    try { const c = path.join(L, 'Caches/OctoShell-com.octoshell.test'); for (const f of fs.readdirSync(c)) if (f !== 'models') fs.rmSync(path.join(c, f), { recursive: true, force: true }) } catch {}
  }
  fs.rmSync(EP, { force: true })
  if (copy || copyIsStale()) { fs.rmSync(APP, { recursive: true, force: true }); fs.mkdirSync(path.dirname(APP), { recursive: true }); execFileSync('ditto', [BUILT, APP]) }
  beforeSpawn?.()
  const bin = exe(APP)
  const CLEAN = [`${HOME}/.local/bin`, `${HOME}/.cargo/bin`, `${HOME}/.local/share/fnm/aliases/default/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':')
  const user = os.userInfo().username
  const out = fs.openSync(path.join(RUN, 'app/app-stdout.log'), 'a')
  launchInfo.spawnedAt = Date.now()
  // An explicit env: nothing from process.env (Claude Code vars would stall the agents).
  spawn(bin, [], { cwd: HOME, detached: true, stdio: ['ignore', out, out], env: { HOME, USER: user, LOGNAME: user, PATH: `${HOME}/Library/Caches/octoshell-run/shim:${CLEAN}`, SHELL: '/bin/zsh', ZDOTDIR: path.join(HOME, 'Library/Caches/octoshell-run/zdot'), ...(process.env.CODEX_CONFIG ? { CODEX_CONFIG: process.env.CODEX_CONFIG } : {}), LANG: 'en_US.UTF-8', TMPDIR: os.tmpdir() } }).unref()
  await must('state', {})
  if (fresh) {
    await waitText('AI Orchestration Engines', { timeout: 90000 })
    await must('click', { role: 'button', name: 'Get started', exact: true })
    await waitText('Welcome to OctoShell', { gone: true })
  }
}

export async function agentTab(name, { provider = 'claude', model = 'claude-haiku-5-5' } = {}) {
  const cwd = path.join(SANDBOX, name); fs.mkdirSync(cwd, { recursive: true })
  if (!fs.existsSync(path.join(cwd, '.git'))) execFileSync('git', ['init', '-q'], { cwd })
  const r = await must('open_tab', { cwd, name, kind: 'agent', provider, model, approval: false, config_dir: provider === 'claude' ? (process.env.OCTO_TEST_CLAUDE_DIR || path.join(HOME, '.claude')) : (process.env.OCTO_TEST_CODEX_DIR || path.join(HOME, '.codex')) })
  await must('select_tab', { tab: name })
  return r
}

export async function shown(text) {
  const f = await call('find', { text, match_case: true })
  if (f.matches?.length) return true
  const s = await call('snapshot', { max_chars: 500000 })
  return (s.tree || '').includes(text)
}
export async function waitText(text, { gone = false, timeout = 30000 } = {}) {
  const t0 = Date.now()
  for (;;) { if ((await shown(text)) !== gone) return; if (Date.now() - t0 > timeout) throw new Error(`waitText ${text} gone=${gone} timed out`); await sleep(300) }
}
