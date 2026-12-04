import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'

const DEFAULT_CANDIDATES = [
  join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy'),
  '/opt/homebrew/bin/agy',
  '/usr/local/bin/agy',
]

function isExecutable(p) {
  if (!p || typeof p !== 'string') return false
  try {
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveAgyBin(configured) {
  if (configured && isExecutable(configured.trim())) return configured.trim()
  const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy'
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, exeName)
    if (isExecutable(candidate)) return candidate
  }
  for (const candidate of DEFAULT_CANDIDATES) {
    if (isExecutable(candidate)) return candidate
  }
  return null
}

function extractUserRequestText(raw) {
  if (typeof raw !== 'string') return ''
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  return (match ? match[1] : raw).trim()
}

export function parseAgyTranscriptJsonl(jsonlText, limit = 6) {
  const messages = []
  for (const line of String(jsonlText || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row
    try { row = JSON.parse(trimmed) } catch { continue }
    if (row.type === 'USER_INPUT' && typeof row.content === 'string') {
      const text = extractUserRequestText(row.content)
      if (text) {
        messages.push({ role: 'user', text, at: row.created_at || '' })
      }
    } else if (row.type === 'PLANNER_RESPONSE' && typeof row.content === 'string' && row.content.trim()) {
      messages.push({ role: 'assistant', text: row.content.trim(), at: row.created_at || '' })
    }
  }
  const maxItems = Math.max(1, Number(limit) || 6) * 2
  return messages.slice(-maxItems)
}

export function readAgySessionHistory(sessionId, limit = 6, baseDirs) {
  if (!sessionId || typeof sessionId !== 'string') return []
  const roots = Array.isArray(baseDirs) && baseDirs.length ? baseDirs : [
    join(homedir(), '.gemini', 'antigravity-cli', 'brain'),
    join(homedir(), '.gemini', 'antigravity', 'brain'),
  ]
  for (const root of roots) {
    const p = join(root, sessionId, '.system_generated', 'logs', 'transcript.jsonl')
    if (existsSync(p)) {
      try {
        return parseAgyTranscriptJsonl(readFileSync(p, 'utf8'), limit)
      } catch {
        return []
      }
    }
  }
  return []
}

function flattenConfigOptions(configOptions, id) {
  if (!Array.isArray(configOptions)) return []
  const opt = configOptions.find(o => o && o.id === id)
  if (!opt || !Array.isArray(opt.options)) return []
  const out = []
  for (const item of opt.options) {
    if (!item) continue
    if (Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (sub?.value) out.push({ id: sub.value, name: sub.name || sub.value })
      }
    } else if (item.value) {
      out.push({ id: item.value, name: item.name || item.value })
    }
  }
  return out
}

function summarizePermission(params) {
  const tc = params?.toolCall || {}
  const title = (tc.title || tc.name || tc.kind || '工具调用').toString().trim()
  const locations = Array.isArray(tc.locations) && tc.locations.length
    ? `\n路径: ${tc.locations.map(l => l.path || l.uri || String(l)).slice(0, 6).join(', ')}`
    : ''
  let raw = ''
  if (tc.rawInput && typeof tc.rawInput === 'object' && Object.keys(tc.rawInput).length) {
    try { raw = `\n参数: ${JSON.stringify(tc.rawInput, null, 2).slice(0, 900)}` } catch {}
  } else if (typeof tc.rawInput === 'string' && tc.rawInput.trim()) {
    raw = `\n参数: ${tc.rawInput.trim().slice(0, 900)}`
  }
  return `Antigravity 请求执行操作:\n${title}${locations}${raw}`.slice(0, 1800)
}

function isInteractionQuestion(params) {
  const tc = params?.toolCall || {}
  const id = String(tc.toolCallId || '')
  if (id.startsWith('interaction_')) return true
  const options = Array.isArray(params?.options) ? params.options : []
  if (!options.length) return false
  const hasStandardAllowReject = options.some(o =>
    o?.kind === 'allow_once' || o?.kind === 'allow_always' || o?.kind === 'reject_once' || o?.kind === 'reject_always',
  )
  return !hasStandardAllowReject && options.length >= 2
}

export class AgyAcpClient {
  constructor(opts = {}) {
    this.configuredBin = opts.agyBin || ''
    this.spawnArgs = Array.isArray(opts.spawnArgs) ? opts.spawnArgs : ['acp', '--stdio']
    this.log = typeof opts.log === 'function' ? opts.log : () => {}
    this.proc = null
    this.rl = null
    this.readyPromise = null
    this.nextId = 1
    this.pending = new Map()
    this.activeTurns = new Map()
    this.loadedSessions = new Set()
    this.cachedModels = []
    this.disposed = false
  }

  get binPath() {
    return resolveAgyBin(this.configuredBin)
  }

  get isRunning() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null)
  }

  get pid() {
    return this.isRunning ? this.proc.pid : null
  }

  async ensureStarted() {
    if (this.disposed) throw new Error('dsh-agy-bridge client is disposed')
    if (this.isRunning && this.readyPromise) return this.readyPromise

    const bin = this.binPath
    if (!bin) {
      throw new Error('未找到本机 agy 可执行文件（已检查配置路径、PATH 及 ~/.local/bin/agy）。')
    }

    const proc = spawn(bin, this.spawnArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    })
    this.proc = proc
    this.loadedSessions.clear()

    proc.stderr?.on('data', chunk => {
      const text = String(chunk).trim()
      if (text) this.log(`[agy acp stderr] ${text.slice(0, 300)}`)
    })

    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    this.rl = rl
    rl.on('line', line => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        return
      }
      this.#handleMessage(msg)
    })

    proc.on('exit', (code, signal) => {
      this.log(`[agy acp] exited (code=${code}, signal=${signal})`)
      if (this.proc === proc) {
        this.proc = null
        this.readyPromise = null
        this.loadedSessions.clear()
      }
      const err = new Error(`agy acp exited unexpectedly (code=${code}, signal=${signal})`)
      for (const { reject } of this.pending.values()) reject(err)
      this.pending.clear()
      for (const turn of this.activeTurns.values()) turn.onError?.(err)
      this.activeTurns.clear()
    })

    this.readyPromise = this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'dsh-agy-bridge', version: '0.2.0' },
    }, 30_000)

    return this.readyPromise
  }

  #send(obj) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('agy acp stdin is closed')
    }
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`)
  }

  notify(method, params) {
    this.#send({ jsonrpc: '2.0', method, params })
  }

  request(method, params, timeoutMs = 60_000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`agy acp request "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs) : null
      this.pending.set(id, {
        resolve: val => { if (timer) clearTimeout(timer); resolve(val) },
        reject: err => { if (timer) clearTimeout(timer); reject(err) },
      })
      try {
        this.#send({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        if (timer) clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  #handleMessage(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error))
        err.code = msg.error.code
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    if (msg.id !== undefined && typeof msg.method === 'string') {
      void this.#handleServerRequest(msg)
      return
    }

    if (typeof msg.method === 'string') {
      this.#handleNotification(msg.method, msg.params || {})
    }
  }

  async #handleServerRequest(msg) {
    const { id, method, params = {} } = msg
    const respond = result => {
      try { this.#send({ jsonrpc: '2.0', id, result }) } catch {}
    }
    const respondError = (code, message) => {
      try { this.#send({ jsonrpc: '2.0', id, error: { code, message } }) } catch {}
    }

    if (method !== 'session/request_permission') {
      respondError(-32601, `Unsupported ACP server request: ${method}`)
      return
    }

    const sessionId = params.sessionId
    const active = (sessionId && this.activeTurns.get(sessionId))
      || (this.activeTurns.size === 1 ? this.activeTurns.values().next().value : null)
    const options = Array.isArray(params.options) ? params.options : []

    try {
      if (isInteractionQuestion(params) && active?.onQuestion) {
        const chosenOptionId = await active.onQuestion(params)
        if (chosenOptionId && options.some(o => o.optionId === chosenOptionId)) {
          respond({ outcome: { outcome: 'selected', optionId: chosenOptionId } })
        } else {
          respond({ outcome: { outcome: 'cancelled' } })
        }
        return
      }

      const allowOpt = options.find(o => o.kind === 'allow_once')
        || options.find(o => o.kind === 'allow_always')
        || options[0]
      const rejectOpt = options.find(o => o.kind === 'reject_once')
        || options.find(o => o.kind === 'reject_always')

      const tc = params.toolCall || {}
      const approved = active?.onPermission
        ? await active.onPermission({
            toolName: `agy:${tc.name || tc.kind || 'tool'}`,
            reason: summarizePermission(params),
            params,
          })
        : false

      if (approved && allowOpt) {
        respond({ outcome: { outcome: 'selected', optionId: allowOpt.optionId } })
      } else if (rejectOpt) {
        respond({ outcome: { outcome: 'selected', optionId: rejectOpt.optionId } })
      } else {
        respond({ outcome: { outcome: 'cancelled' } })
      }
    } catch (err) {
      this.log(`[agy acp] permission handler failed: ${String(err)}`)
      respond({ outcome: { outcome: 'cancelled' } })
    }
  }

  #handleNotification(method, params) {
    if (method !== 'session/update') return
    const sessionId = params.sessionId
    const update = params.update || {}
    const active = sessionId ? this.activeTurns.get(sessionId) : null

    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      const models = flattenConfigOptions(update.configOptions, 'model')
      if (models.length) this.cachedModels = models
      return
    }

    if (!active) return

    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
      active.text += update.content.text
      active.onDelta?.(update.content.text)
      return
    }

    if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
      active.onReasoningDelta?.(update.content.text)
    }
  }

  #captureModels(configOptions) {
    const models = flattenConfigOptions(configOptions, 'model')
    if (models.length) this.cachedModels = models
  }

  async listSessions({ query, limit = 15 } = {}) {
    await this.ensureStarted()
    const res = await this.request('session/list', {}, 30_000)
    let sessions = Array.isArray(res?.sessions) ? res.sessions : []
    if (query && query.trim()) {
      const q = query.trim().toLowerCase()
      sessions = sessions.filter(s =>
        (s.title || '').toLowerCase().includes(q)
        || (s.cwd || '').toLowerCase().includes(q)
        || (s.sessionId || '').toLowerCase().includes(q),
      )
    }
    return sessions.slice(0, limit).map(s => ({
      sessionId: s.sessionId,
      title: (s.title || '').trim(),
      cwd: s.cwd || '',
      updatedAt: s.updatedAt || '',
    }))
  }

  readHistory(sessionId, limit = 6) {
    return readAgySessionHistory(sessionId, limit)
  }

  async listModels() {
    if (this.cachedModels.length) return this.cachedModels
    try {
      const bin = this.binPath
      if (bin) {
        const out = await new Promise((resolve, reject) => {
          const p = spawn(bin, ['models'], { stdio: ['ignore', 'pipe', 'ignore'] })
          let buf = ''
          p.stdout.on('data', d => { buf += String(d) })
          p.on('error', reject)
          p.on('close', () => resolve(buf))
        })
        const parsed = []
        for (const line of out.split(/\r?\n/)) {
          const m = line.trim().match(/^([a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i)
          if (m && !m[1].toLowerCase().startsWith('id')) {
            parsed.push({ id: m[1].trim(), name: m[2].trim() })
          }
        }
        if (parsed.length) {
          this.cachedModels = parsed
          return parsed
        }
      }
    } catch {}
    return [{ id: 'default', name: 'Antigravity 默认模型' }]
  }

  async ensureSession({ agySessionId, cwd, forceNew = false } = {}) {
    await this.ensureStarted()
    const effectiveCwd = cwd || homedir()

    if (agySessionId && !forceNew) {
      if (this.loadedSessions.has(agySessionId)) {
        return { agySessionId, resumed: true }
      }
      try {
        const res = await this.request('session/resume', {
          sessionId: agySessionId,
          cwd: effectiveCwd,
          mcpServers: [],
        }, 30_000)
        this.#captureModels(res?.configOptions)
        this.loadedSessions.add(agySessionId)
        return { agySessionId, resumed: true }
      } catch (resumeErr) {
        this.log(`[agy acp] session/resume failed for ${agySessionId}, trying session/load: ${String(resumeErr)}`)
        const res = await this.request('session/load', {
          sessionId: agySessionId,
          cwd: effectiveCwd,
          mcpServers: [],
        }, 30_000)
        this.#captureModels(res?.configOptions)
        this.loadedSessions.add(agySessionId)
        return { agySessionId, resumed: true }
      }
    }

    const res = await this.request('session/new', {
      cwd: effectiveCwd,
      mcpServers: [],
    }, 30_000)
    const newId = res?.sessionId
    if (!newId) throw new Error('agy acp session/new did not return sessionId')
    this.#captureModels(res?.configOptions)
    this.loadedSessions.add(newId)
    return { agySessionId: newId, resumed: false }
  }

  async runTurn({
    agySessionId,
    prompt,
    model,
    effort,
    mode,
    signal,
    onDelta,
    onReasoningDelta,
    onPermission,
    onQuestion,
  }) {
    await this.ensureStarted()
    if (this.activeTurns.has(agySessionId)) {
      throw new Error(`Antigravity 会话 ${agySessionId} 当前正忙，请等待本轮结束。`)
    }

    if (model && model !== 'default') {
      await this.request('session/set_config_option', {
        sessionId: agySessionId,
        configId: 'model',
        value: model,
      }, 15_000).catch(() => {})
    }
    if (effort) {
      await this.request('session/set_config_option', {
        sessionId: agySessionId,
        configId: 'reasoning_effort',
        value: effort,
      }, 15_000).catch(() => {})
    }
    if (mode) {
      await this.request('session/set_config_option', {
        sessionId: agySessionId,
        configId: 'mode',
        value: mode,
      }, 15_000).catch(() => {})
    }

    const active = {
      agySessionId,
      text: '',
      onDelta,
      onReasoningDelta,
      onPermission,
      onQuestion,
      onError: null,
    }
    this.activeTurns.set(agySessionId, active)

    const onAbort = () => {
      try { this.notify('session/cancel', { sessionId: agySessionId }) } catch {}
    }
    if (signal) {
      if (signal.aborted) {
        this.activeTurns.delete(agySessionId)
        throw new Error('Aborted')
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      const res = await this.request('session/prompt', {
        sessionId: agySessionId,
        prompt: [{ type: 'text', text: prompt }],
      }, 0)
      return {
        agySessionId,
        stopReason: res?.stopReason || 'end_turn',
        text: active.text,
      }
    } finally {
      this.activeTurns.delete(agySessionId)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }

  dispose() {
    this.disposed = true
    try { this.rl?.close() } catch {}
    if (this.proc && !this.proc.killed) {
      try { this.proc.kill('SIGTERM') } catch {}
    }
    this.proc = null
    this.readyPromise = null
  }
}
