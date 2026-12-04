import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'

const DEFAULT_CANDIDATES = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex'),
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex',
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

export function resolveCodexBin(configured) {
  if (configured && isExecutable(configured.trim())) return configured.trim()
  const exeName = process.platform === 'win32' ? 'codex.exe' : 'codex'
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, exeName)
    if (isExecutable(candidate)) return candidate
  }
  for (const candidate of DEFAULT_CANDIDATES) {
    if (isExecutable(candidate)) return candidate
  }
  return null
}

function summarizeApproval(kind, params) {
  if (kind === 'command') {
    const cmd = typeof params?.command === 'string'
      ? params.command
      : Array.isArray(params?.command)
        ? params.command.join(' ')
        : JSON.stringify(params?.command ?? params?.parsedCmd ?? '')
    const cwd = params?.cwd ? `\n工作目录: ${params.cwd}` : ''
    const reason = params?.reason ? `\n原因: ${params.reason}` : ''
    return `Codex 请求执行命令:\n${cmd}${cwd}${reason}`.slice(0, 1800)
  }
  const reason = params?.reason ? `\n原因: ${params.reason}` : ''
  const root = params?.grantRoot ? `\n目录: ${params.grantRoot}` : ''
  const files = params?.fileChanges && typeof params.fileChanges === 'object'
    ? `\n文件: ${Object.keys(params.fileChanges).slice(0, 10).join(', ')}`
    : ''
  return `Codex 请求修改文件:${root}${files}${reason}`.slice(0, 1800)
}

function extractCodexTurnMessages(turns) {
  const out = []
  if (!Array.isArray(turns)) return out
  for (const turn of turns) {
    const items = Array.isArray(turn?.items) ? turn.items : []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 'userMessage') {
        const parts = Array.isArray(item.content)
          ? item.content.filter(c => c?.type === 'text' && c.text).map(c => c.text)
          : typeof item.text === 'string' ? [item.text] : []
        const text = parts.join('\n').trim()
        if (text) out.push({ role: 'user', text, at: '' })
      } else if (item.type === 'agentMessage') {
        const text = typeof item.text === 'string'
          ? item.text.trim()
          : Array.isArray(item.content)
            ? item.content.filter(c => c?.type === 'text' && c.text).map(c => c.text).join('\n').trim()
            : ''
        if (text) out.push({ role: 'assistant', text, at: '' })
      }
    }
  }
  return out
}

export class CodexAppServerClient {
  constructor(opts = {}) {
    this.configuredBin = opts.codexBin || ''
    this.spawnArgs = Array.isArray(opts.spawnArgs) ? opts.spawnArgs : ['app-server', '--stdio']
    this.log = typeof opts.log === 'function' ? opts.log : () => {}
    this.proc = null
    this.rl = null
    this.readyPromise = null
    this.nextId = 1
    this.pending = new Map()
    this.activeTurns = new Map()
    this.loadedThreads = new Set()
    this.disposed = false
  }

  get binPath() {
    return resolveCodexBin(this.configuredBin)
  }

  get isRunning() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null)
  }

  get pid() {
    return this.isRunning ? this.proc.pid : null
  }

  async ensureStarted() {
    if (this.disposed) throw new Error('dsh-agy-bridge codex client is disposed')
    if (this.isRunning && this.readyPromise) return this.readyPromise

    const bin = this.binPath
    if (!bin) {
      throw new Error('未找到本机 codex 可执行文件（已检查 PATH、ChatGPT.app 内置路径及 ~/.local/bin/codex）。')
    }

    const proc = spawn(bin, this.spawnArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    })
    this.proc = proc
    this.loadedThreads.clear()

    proc.stderr?.on('data', chunk => {
      const text = String(chunk).trim()
      if (text) this.log(`[codex app-server stderr] ${text.slice(0, 300)}`)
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
      this.log(`[codex app-server] exited (code=${code}, signal=${signal})`)
      if (this.proc === proc) {
        this.proc = null
        this.readyPromise = null
        this.loadedThreads.clear()
      }
      const err = new Error(`codex app-server exited unexpectedly (code=${code}, signal=${signal})`)
      for (const { reject } of this.pending.values()) reject(err)
      this.pending.clear()
      for (const turn of this.activeTurns.values()) turn.reject(err)
      this.activeTurns.clear()
    })

    this.readyPromise = (async () => {
      const init = await this.request('initialize', {
        clientInfo: { name: 'dsh-agy-bridge', version: '0.2.0' },
      })
      this.notify('initialized', {})
      return init
    })()

    return this.readyPromise
  }

  #send(obj) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('codex app-server stdin is closed')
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
        reject(new Error(`codex app-server request "${method}" timed out after ${timeoutMs}ms`))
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
    const threadId = params.threadId || params.conversationId || null
    const active = (threadId && this.activeTurns.get(threadId))
      || (this.activeTurns.size === 1 ? this.activeTurns.values().next().value : null)

    const respond = result => {
      try { this.#send({ jsonrpc: '2.0', id, result }) } catch {}
    }
    const respondError = (code, message) => {
      try { this.#send({ jsonrpc: '2.0', id, error: { code, message } }) } catch {}
    }

    try {
      if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
        const isLegacy = method === 'execCommandApproval'
        const approved = active?.onApproval
          ? await active.onApproval({
              kind: 'command',
              toolName: 'codex:command',
              reason: summarizeApproval('command', params),
              params,
            })
          : false
        respond({ decision: approved ? (isLegacy ? 'approved' : 'accept') : (isLegacy ? 'denied' : 'decline') })
        return
      }

      if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
        const isLegacy = method === 'applyPatchApproval'
        const approved = active?.onApproval
          ? await active.onApproval({
              kind: 'fileChange',
              toolName: 'codex:file_change',
              reason: summarizeApproval('fileChange', params),
              params,
            })
          : false
        respond({ decision: approved ? (isLegacy ? 'approved' : 'accept') : (isLegacy ? 'denied' : 'decline') })
        return
      }

      if (method === 'item/tool/requestUserInput') {
        if (active?.onUserInput) {
          const answers = await active.onUserInput(params)
          respond({ answers: answers ?? {} })
          return
        }
        respond({ answers: {} })
        return
      }

      respondError(-32601, `Unsupported server request: ${method}`)
    } catch (err) {
      this.log(`[codex app-server] server request ${method} failed: ${String(err)}`)
      if (method.includes('Approval')) {
        const isLegacy = method === 'execCommandApproval' || method === 'applyPatchApproval'
        respond({ decision: isLegacy ? 'denied' : 'decline' })
      } else {
        respondError(-32000, err instanceof Error ? err.message : String(err))
      }
    }
  }

  #handleNotification(method, params) {
    const threadId = params.threadId
    const active = threadId ? this.activeTurns.get(threadId) : null
    if (!active) return

    if (method === 'turn/started' && params.turn?.id) {
      active.turnId = params.turn.id
      return
    }

    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      active.text += params.delta
      active.onDelta?.(params.delta)
      return
    }

    if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && typeof params.delta === 'string') {
      active.onReasoningDelta?.(params.delta)
      return
    }

    if (method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item?.text === 'string') {
      if (!active.text) {
        active.text = params.item.text
        active.onDelta?.(params.item.text)
      }
      return
    }

    if (method === 'turn/completed') {
      const turn = params.turn || {}
      this.activeTurns.delete(threadId)
      if (turn.status === 'failed') {
        const msg = turn.error?.message || 'Codex turn failed'
        active.reject(new Error(msg))
      } else {
        active.resolve({
          threadId,
          turnId: turn.id || active.turnId,
          status: turn.status || 'completed',
          text: active.text,
        })
      }
    }
  }

  async listThreads({ limit = 15, searchTerm, archived = false } = {}) {
    await this.ensureStarted()
    const params = { limit, archived }
    if (searchTerm && searchTerm.trim()) params.searchTerm = searchTerm.trim()
    const res = await this.request('thread/list', params)
    const items = Array.isArray(res?.data) ? res.data : []
    return items.map(t => ({
      sessionId: t.id,
      title: (t.name || '').trim() || (t.preview || '').replace(/\s+/g, ' ').trim().slice(0, 100),
      cwd: t.cwd || '',
      model: t.model || '',
      updatedAt: t.updatedAt ? new Date(t.updatedAt * 1000).toISOString() : '',
    }))
  }

  async readHistory(threadId, limit = 6) {
    await this.ensureStarted()
    const count = Math.max(1, Number(limit) || 6)
    try {
      const res = await this.request('thread/turns/list', {
        threadId,
        limit: count,
        itemsView: 'full',
      }, 30_000)
      const turns = Array.isArray(res?.data) ? [...res.data].reverse() : []
      const msgs = extractCodexTurnMessages(turns)
      if (msgs.length) return msgs.slice(-(count * 2))
    } catch {}
    const res = await this.request('thread/read', { threadId, includeTurns: true }, 30_000)
    const turns = res?.thread?.turns || []
    return extractCodexTurnMessages(turns).slice(-(count * 2))
  }

  async listModels() {
    await this.ensureStarted()
    const res = await this.request('model/list', { limit: 50 })
    const items = Array.isArray(res?.data) ? res.data : []
    return items
      .filter(m => m && (m.id || m.model))
      .map(m => ({
        id: m.id || m.model,
        name: m.displayName || m.name || m.id || m.model,
      }))
  }

  async ensureThread({ threadId, cwd, model, approvalPolicy, sandbox, forceNew = false } = {}) {
    await this.ensureStarted()
    if (threadId && !forceNew) {
      if (!this.loadedThreads.has(threadId)) {
        const params = { threadId }
        if (cwd) params.cwd = cwd
        if (model) params.model = model
        if (approvalPolicy) params.approvalPolicy = approvalPolicy
        if (sandbox) params.sandbox = sandbox
        const res = await this.request('thread/resume', params)
        this.loadedThreads.add(threadId)
        return {
          threadId: res?.thread?.id || threadId,
          thread: res?.thread || null,
          resumed: true,
        }
      }
      return { threadId, thread: null, resumed: true }
    }
    const params = {}
    if (cwd) params.cwd = cwd
    if (model) params.model = model
    if (approvalPolicy) params.approvalPolicy = approvalPolicy
    if (sandbox) params.sandbox = sandbox
    const res = await this.request('thread/start', params)
    const newId = res?.thread?.id
    if (!newId) throw new Error('codex app-server thread/start did not return thread.id')
    this.loadedThreads.add(newId)
    return {
      threadId: newId,
      thread: res.thread,
      resumed: false,
    }
  }

  async runTurn({
    threadId,
    prompt,
    cwd,
    model,
    effort,
    approvalPolicy,
    signal,
    onDelta,
    onReasoningDelta,
    onApproval,
    onUserInput,
  }) {
    await this.ensureStarted()
    if (this.activeTurns.has(threadId)) {
      throw new Error(`Codex 会话 ${threadId} 当前正忙，请等待本轮结束。`)
    }

    let resolveTurn, rejectTurn
    const done = new Promise((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })

    const active = {
      threadId,
      turnId: null,
      text: '',
      onDelta,
      onReasoningDelta,
      onApproval,
      onUserInput,
      resolve: resolveTurn,
      reject: rejectTurn,
    }
    this.activeTurns.set(threadId, active)

    const onAbort = () => {
      if (active.turnId) {
        this.request('turn/interrupt', { threadId, turnId: active.turnId }, 5_000).catch(() => {})
      }
      this.activeTurns.delete(threadId)
      rejectTurn(new Error('Aborted'))
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return done
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      const params = {
        threadId,
        input: [{ type: 'text', text: prompt }],
      }
      if (cwd) params.cwd = cwd
      if (model) params.model = model
      if (effort) params.effort = effort
      if (approvalPolicy) params.approvalPolicy = approvalPolicy

      const started = await this.request('turn/start', params, 30_000)
      if (started?.turn?.id) active.turnId = started.turn.id
      return await done
    } catch (err) {
      this.activeTurns.delete(threadId)
      throw err
    } finally {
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
