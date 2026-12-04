import { BindingStore } from './bindings.js'
import { AgyAcpClient } from './agy-client.js'
import { CodexAppServerClient } from './codex-client.js'

export const name = 'dsh-agy-bridge'
export const AGY_PROVIDER_ID = 'agy-bridge'
export const CODEX_PROVIDER_ID = 'codex-bridge'
export const PROVIDER_ID = AGY_PROVIDER_ID
export const inject = ['llm', 'agents', 'approval']

function extractLastUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    if (typeof m.content === 'string') return m.content.trim()
    if (Array.isArray(m.content)) {
      const parts = m.content
        .filter(b => b && b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
      if (parts.length) return parts.join('\n').trim()
    }
  }
  return ''
}

export function formatSessionList(label, cmdName, sessions, attachedId) {
  if (!sessions.length) return `未找到本机 ${label} 会话。`
  const lines = sessions.map((s, i) => {
    const mark = attachedId && s.sessionId === attachedId ? ' [当前已接入]' : ''
    const title = s.title || '(无标题)'
    const when = s.updatedAt ? new Date(s.updatedAt).toLocaleString('zh-CN', { hour12: false }) : ''
    const cwd = s.cwd ? `\n   目录: ${s.cwd}` : ''
    return `${i + 1}. ${title}${mark}\n   ID: ${s.sessionId}${when ? ` · ${when}` : ''}${cwd}`
  })
  return `本机 ${label} 最近会话（共 ${sessions.length} 条）：\n\n${lines.join('\n\n')}\n\n发送 \`/${cmdName} attach <序号或ID>\` 接入并持久持有；发 \`/${cmdName} history [轮数]\` 查看最近对话记录。`
}

export function formatHistoryMessages(label, sessionId, messages) {
  if (!messages.length) {
    return `${label} 会话 \`${sessionId}\` 暂无可读取的本地对话记录。`
  }
  const lines = messages.map(m => {
    const who = m.role === 'user' ? '👤 用户' : `🤖 ${label}`
    const body = m.text.length > 600 ? `${m.text.slice(0, 600)}…` : m.text
    return `${who}:\n${body}`
  })
  return `${label} 会话 \`${sessionId}\` 最近记录：\n\n${lines.join('\n\n---\n\n')}`
}

function resolveSessionContext(ctx, agent) {
  try {
    const session = agent?.session
    const approvalSetting = session ? (ctx.approval?.overrideOf?.(session) ?? ctx.approval?.config?.policy ?? 'ask') : 'ask'
    const sandboxPolicy = session ? ctx.get?.('sandboxPolicy')?.resolve?.({ session }) : null
    const cwd = sandboxPolicy?.workspaceRoot || session?.cwd || undefined
    const mode = sandboxPolicy?.mode || 'workspace-write'
    const autoApprove = approvalSetting === 'never'
    return { cwd, mode, autoApprove }
  } catch {
    return { cwd: undefined, mode: 'workspace-write', autoApprove: false }
  }
}

function makeApprovalHandler(ctx, agent, signal, autoApprove) {
  return async ({ toolName, reason }) => {
    if (autoApprove) return true
    if (!agent || !ctx.approval?.request) return false
    const outcome = await ctx.approval.request({
      agent,
      toolName,
      reason,
      signal,
    })
    return outcome === 'allowed-once' || outcome === 'allowed' || outcome === 'allow'
  }
}

function makeAgyQuestionHandler(ctx, agent, signal) {
  return async params => {
    const uq = ctx.get?.('userQuestions')
    const tc = params?.toolCall || {}
    const options = Array.isArray(params?.options) ? params.options : []
    if (!agent || !uq?.ask || !options.length) return null
    const qid = tc.toolCallId || 'agy_question'
    const labeled = options.map((o, i) => ({
      optionId: o.optionId,
      label: `${i + 1}. ${(o.name || o.optionId).toString().trim().slice(0, 200)}`,
    }))
    const reply = await uq.ask({
      agent,
      signal,
      questions: [{
        id: qid,
        question: (tc.title || 'Antigravity 请你选择一项：').toString().trim().slice(0, 1800),
        options: labeled.map(item => ({ label: item.label })),
      }],
    })
    const answer = reply && typeof reply === 'object' ? reply[qid] : null
    if (typeof answer !== 'string') return null
    const matched = labeled.find(item => item.label === answer || item.optionId === answer)
    if (matched) return matched.optionId
    const num = Number.parseInt(answer.trim(), 10)
    if (Number.isInteger(num) && num >= 1 && num <= labeled.length) {
      return labeled[num - 1].optionId
    }
    return null
  }
}

function makeCodexUserInputHandler(ctx, agent, signal) {
  return async params => {
    const uq = ctx.get?.('userQuestions')
    if (!agent || !uq?.ask || !Array.isArray(params?.questions) || !params.questions.length) {
      return {}
    }
    const questions = params.questions.map((q, idx) => ({
      id: q.id || `q_${idx}`,
      question: q.question || q.header || '请选择',
      options: Array.isArray(q.options)
        ? q.options.map(o => ({
            label: typeof o === 'string' ? o : (o.label || String(o)),
            description: typeof o === 'object' ? o.description : undefined,
          }))
        : [],
    }))
    const reply = await uq.ask({ agent, signal, questions })
    const answers = {}
    if (reply && typeof reply === 'object') {
      for (const q of questions) {
        const val = reply[q.id]
        if (val !== undefined) {
          answers[q.id] = { answers: Array.isArray(val) ? val.map(String) : [String(val)] }
        }
      }
    }
    return answers
  }
}

class UnifiedBridgeAdapter {
  constructor({ ctx, backend, providerId, providerName, modelPrefix, client, bindings }) {
    this.ctx = ctx
    this.backend = backend
    this.providerId = providerId
    this.providerName = providerName
    this.modelPrefix = modelPrefix
    this.client = client
    this.bindings = bindings
    this.cachedModels = null
  }

  providerInfo() {
    return { id: this.providerId, name: this.providerName }
  }

  async listModels() {
    try {
      const models = await this.client.listModels()
      if (models.length) {
        this.cachedModels = models.map(m => ({
          id: m.id,
          name: `${this.modelPrefix} · ${m.name}`,
          contextWindow: 200_000,
          maxOutputTokens: 32_768,
        }))
        return this.cachedModels
      }
    } catch {}
    if (this.cachedModels?.length) return this.cachedModels
    return [{ id: 'default', name: `${this.modelPrefix} · 默认模型（跟随当前会话）`, contextWindow: 200_000, maxOutputTokens: 32_768 }]
  }

  async resolveModel(_provider, model) {
    const list = await this.listModels()
    const found = list.find(m => m.id === model)
    return found ?? {
      id: model || 'default',
      name: `${this.modelPrefix} · ${model || 'default'}`,
      contextWindow: 200_000,
      maxOutputTokens: 32_768,
    }
  }

  async prepareCall(provider, model, signal) {
    const resolved = await this.resolveModel(provider, model, signal)
    return {
      model: resolved,
      stream: options => this.stream(options),
    }
  }

  async *stream(options) {
    const prompt = extractLastUserText(options.messages)
    if (!prompt) {
      yield { type: 'text-delta', text: '（未收到有效文本输入）' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const dshSessionId = options.sessionId
    const agent = dshSessionId ? this.ctx.agents.get(dshSessionId) : null
    const { cwd, mode, autoApprove } = resolveSessionContext(this.ctx, agent)
    const binding = dshSessionId ? this.bindings.get(this.backend, dshSessionId) : null
    const modelArg = options.model && options.model !== 'default' ? options.model : undefined

    const queue = []
    let notifyWaiter = null
    let finished = false
    let streamError = null
    const push = item => {
      queue.push(item)
      if (notifyWaiter) {
        const fn = notifyWaiter
        notifyWaiter = null
        fn()
      }
    }

    const onApproval = makeApprovalHandler(this.ctx, agent, options.signal, autoApprove)
    let turnPromise

    if (this.backend === 'agy') {
      const ensured = await this.client.ensureSession({
        agySessionId: binding?.sessionId,
        cwd: binding?.cwd || cwd,
      })
      if (dshSessionId && (!binding || binding.sessionId !== ensured.agySessionId)) {
        this.bindings.set('agy', dshSessionId, {
          sessionId: ensured.agySessionId,
          title: binding?.title || '',
          cwd: binding?.cwd || cwd || '',
        })
      }
      turnPromise = this.client.runTurn({
        agySessionId: ensured.agySessionId,
        prompt,
        model: modelArg,
        effort: options.reasoningEffort,
        mode: 'default',
        signal: options.signal,
        onDelta: delta => push({ type: 'text-delta', text: delta }),
        onReasoningDelta: delta => push({ type: 'reasoning-delta', text: delta }),
        onPermission: onApproval,
        onQuestion: makeAgyQuestionHandler(this.ctx, agent, options.signal),
      })
    } else {
      const approvalPolicy = autoApprove ? 'never' : 'on-request'
      const ensured = await this.client.ensureThread({
        threadId: binding?.sessionId,
        cwd: binding?.cwd || cwd,
        model: modelArg,
        approvalPolicy,
        sandbox: mode,
      })
      if (dshSessionId && (!binding || binding.sessionId !== ensured.threadId)) {
        this.bindings.set('codex', dshSessionId, {
          sessionId: ensured.threadId,
          title: ensured.thread?.name || binding?.title || '',
          cwd: ensured.thread?.cwd || binding?.cwd || cwd || '',
        })
      }
      turnPromise = this.client.runTurn({
        threadId: ensured.threadId,
        prompt,
        cwd: binding?.cwd || cwd,
        model: modelArg,
        effort: options.reasoningEffort,
        approvalPolicy,
        signal: options.signal,
        onDelta: delta => push({ type: 'text-delta', text: delta }),
        onReasoningDelta: delta => push({ type: 'reasoning-delta', text: delta }),
        onApproval,
        onUserInput: makeCodexUserInputHandler(this.ctx, agent, options.signal),
      })
    }

    const settled = turnPromise.then(
      () => { finished = true; push(null) },
      err => { streamError = err; finished = true; push(null) },
    )

    while (true) {
      while (queue.length > 0) {
        const item = queue.shift()
        if (item === null) break
        yield item
      }
      if (finished) break
      await new Promise(resolve => { notifyWaiter = resolve })
    }

    await settled.catch(() => {})
    if (streamError) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: `${this.backend.toUpperCase()}_BRIDGE_ERROR`,
            message: streamError instanceof Error ? streamError.message : String(streamError),
          },
        },
      }
      return
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function registerBackendCommand(commands, { ctx, backend, label, providerId, client, bindings }) {
  return commands.register({
    name: backend,
    description: `管理并接入本机 ${label} 会话：/${backend} [list [关键词] | attach <序号或ID> | history [轮数] | new | status | detach]`,
    input: { hint: '[list [query] | attach <num|id> | history [N] | new | status | detach]' },
    async handler(invocation) {
      const sessionId = invocation?.agent?.session?.id || invocation?.session?.id || invocation?.sessionId || ''
      const raw = (invocation?.rawInput ?? '').trim()
      const [subcmd = 'list', ...rest] = raw ? raw.split(/\s+/) : ['list']
      const arg = rest.join(' ').trim()

      if (subcmd === 'list' || subcmd === 'ls') {
        const items = backend === 'agy'
          ? await client.listSessions({ query: arg || undefined, limit: 15 })
          : await client.listThreads({ searchTerm: arg || undefined, limit: 15 })
        bindings.rememberList(backend, sessionId, items)
        const cur = sessionId ? bindings.get(backend, sessionId)?.sessionId : null
        return { kind: 'success', text: formatSessionList(label, backend, items, cur) }
      }

      if (subcmd === 'attach' || subcmd === 'use' || subcmd === 'resume') {
        if (!arg) return { kind: 'error', text: `用法：/${backend} attach <序号或ID>（先发 /${backend} list 查看序号）` }
        if (!sessionId) return { kind: 'error', text: '无法识别当前 DSH 会话 ID，请在具体对话中执行。' }
        const resolved = bindings.resolveRef(backend, sessionId, arg)
        if (!resolved) return { kind: 'error', text: `未找到序号或 ID "${arg}"，请先运行 /${backend} list。` }

        let saved
        if (backend === 'agy') {
          const ensured = await client.ensureSession({ agySessionId: resolved.sessionId, cwd: resolved.cwd || undefined })
          saved = bindings.set('agy', sessionId, { sessionId: ensured.agySessionId, title: resolved.title || '', cwd: resolved.cwd || '' })
        } else {
          const ensured = await client.ensureThread({ threadId: resolved.sessionId, cwd: resolved.cwd || undefined })
          saved = bindings.set('codex', sessionId, {
            sessionId: ensured.threadId,
            title: ensured.thread?.name || resolved.title || '',
            cwd: ensured.thread?.cwd || resolved.cwd || '',
          })
        }
        return {
          kind: 'success',
          text: `已接入本机 ${label} 会话：\n• 标题：${saved.title || '(无标题)'}\n• Session ID：${saved.sessionId}${saved.cwd ? `\n• 目录：${saved.cwd}` : ''}\n\n切到 \`${providerId}\` 模型即可持续对话，或发 \`/${backend} history\` 查看历史记录。`,
        }
      }

      if (subcmd === 'history' || subcmd === 'hist') {
        const parts = arg ? arg.split(/\s+/) : []
        let targetId = sessionId ? bindings.get(backend, sessionId)?.sessionId : null
        let limit = 5
        if (parts.length === 1) {
          if (/^\d+$/.test(parts[0]) && Number(parts[0]) <= 20 && targetId) {
            limit = Number(parts[0])
          } else {
            const resolved = bindings.resolveRef(backend, sessionId, parts[0])
            targetId = resolved?.sessionId || parts[0]
          }
        } else if (parts.length >= 2) {
          const resolved = bindings.resolveRef(backend, sessionId, parts[0])
          targetId = resolved?.sessionId || parts[0]
          if (/^\d+$/.test(parts[1])) limit = Math.min(20, Math.max(1, Number(parts[1])))
        }
        if (!targetId) {
          return { kind: 'error', text: `当前尚未接入 ${label} 会话。请先执行 /${backend} attach <序号或ID>，或指定 /${backend} history <ID> [轮数]。` }
        }
        const messages = await client.readHistory(targetId, limit)
        return { kind: 'success', text: formatHistoryMessages(label, targetId, messages) }
      }

      if (subcmd === 'new') {
        if (!sessionId) return { kind: 'error', text: '无法识别当前 DSH 会话 ID。' }
        const agent = ctx.agents.get(sessionId)
        const { cwd, mode, autoApprove } = resolveSessionContext(ctx, agent)
        const newId = backend === 'agy'
          ? (await client.ensureSession({ cwd, forceNew: true })).agySessionId
          : (await client.ensureThread({ cwd, approvalPolicy: autoApprove ? 'never' : 'on-request', sandbox: mode, forceNew: true })).threadId
        const saved = bindings.set(backend, sessionId, { sessionId: newId, title: '', cwd: cwd || '' })
        return {
          kind: 'success',
          text: `已为当前会话新建并绑定 ${label} 会话：\n• Session ID：${saved.sessionId}${saved.cwd ? `\n• 目录：${saved.cwd}` : ''}`,
        }
      }

      if (subcmd === 'detach' || subcmd === 'unbind') {
        if (!sessionId) return { kind: 'error', text: '无法识别当前 DSH 会话 ID。' }
        const removed = bindings.delete(backend, sessionId)
        return { kind: 'success', text: removed ? `已解除当前会话与 ${label} 会话的绑定。` : `当前会话尚未绑定任何 ${label} 会话。` }
      }

      if (subcmd === 'status') {
        const cur = sessionId ? bindings.get(backend, sessionId) : null
        const bin = client.binPath || '(未找到)'
        const procInfo = client.isRunning ? `运行中 (PID ${client.pid})` : '待机（按需自动拉起）'
        return {
          kind: 'success',
          text: cur
            ? `${label} Bridge 状态：\n• 二进制：${bin}\n• 服务进程：${procInfo}\n• 当前持有会话：${cur.title || '(无标题)'}\n• Session ID：${cur.sessionId}${cur.cwd ? `\n• 目录：${cur.cwd}` : ''}`
            : `${label} Bridge 状态：\n• 二进制：${bin}\n• 服务进程：${procInfo}\n• 当前尚未绑定 ${label} 会话（发 /${backend} list 查看或 /${backend} new 新建）。`,
        }
      }

      return { kind: 'error', text: `未知子命令 "${subcmd}"。用法：/${backend} [list [关键词] | attach <序号或ID> | history [轮数] | new | status | detach]` }
    },
  })
}

function registerBackendTools(tools, { ctx, backend, label, listToolName, attachToolName, historyToolName, sendToolName, client, bindings }) {
  const disposers = []

  disposers.push(tools.register({
    name: listToolName,
    description: `List or search local ${label} sessions so the user can pick one to attach and intervene in.`,
    parameters: {
      query: { type: 'string', description: 'Optional keyword to filter by title, cwd, or sessionId.' },
      limit: { type: 'number', description: 'Maximum number of sessions to return (1-30, default 15).' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const dshSessionId = exec.agent?.session?.id || ''
      const limit = Math.min(30, Math.max(1, Number(args.limit) || 15))
      const items = backend === 'agy'
        ? await client.listSessions({ query: args.query, limit })
        : await client.listThreads({ searchTerm: args.query, limit })
      bindings.rememberList(backend, dshSessionId, items)
      const cur = dshSessionId ? bindings.get(backend, dshSessionId)?.sessionId : null
      return formatSessionList(label, backend, items, cur)
    },
    presentCall: args => ({ card: 'generic', title: `列出本机 ${label} 会话`, kind: 'read', rawInput: args }),
  }))

  disposers.push(tools.register({
    name: attachToolName,
    description: `Attach the current DSH / IM session to an existing local ${label} session by index or ID, or pass "new" to create a fresh one.`,
    parameters: {
      target: { type: 'string', required: true, description: `Index (e.g. "1") from ${listToolName}, full/prefix sessionId, or "new".` },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const dshSessionId = exec.agent?.session?.id || ''
      if (!dshSessionId) throw new Error('无法获取当前 DSH 会话 ID')
      const rawTarget = String(args.target).trim()
      if (rawTarget.toLowerCase() === 'new') {
        const { cwd, mode, autoApprove } = resolveSessionContext(ctx, exec.agent)
        const newId = backend === 'agy'
          ? (await client.ensureSession({ cwd, forceNew: true })).agySessionId
          : (await client.ensureThread({ cwd, approvalPolicy: autoApprove ? 'never' : 'on-request', sandbox: mode, forceNew: true })).threadId
        const saved = bindings.set(backend, dshSessionId, { sessionId: newId, title: '', cwd: cwd || '' })
        return JSON.stringify({ ok: true, created: true, attached: saved }, null, 2)
      }
      const resolved = bindings.resolveRef(backend, dshSessionId, rawTarget)
      if (!resolved) throw new Error(`未找到序号或 ID "${rawTarget}"，请先调用 ${listToolName}。`)
      let saved
      if (backend === 'agy') {
        const ensured = await client.ensureSession({ agySessionId: resolved.sessionId, cwd: resolved.cwd || undefined })
        saved = bindings.set('agy', dshSessionId, { sessionId: ensured.agySessionId, title: resolved.title || '', cwd: resolved.cwd || '' })
      } else {
        const ensured = await client.ensureThread({ threadId: resolved.sessionId, cwd: resolved.cwd || undefined })
        saved = bindings.set('codex', dshSessionId, {
          sessionId: ensured.threadId,
          title: ensured.thread?.name || resolved.title || '',
          cwd: ensured.thread?.cwd || resolved.cwd || '',
        })
      }
      return JSON.stringify({ ok: true, attached: saved }, null, 2)
    },
    presentCall: args => ({ card: 'generic', title: `接入本机 ${label} 会话`, kind: 'write', rawInput: args }),
  }))

  disposers.push(tools.register({
    name: historyToolName,
    description: `Read the recent conversation turns of the attached (or specified) local ${label} session.`,
    parameters: {
      sessionId: { type: 'string', description: 'Optional sessionId or list index. Defaults to the attached session.' },
      limit: { type: 'number', description: 'Number of recent turns to read (1-20, default 5).' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const dshSessionId = exec.agent?.session?.id || ''
      const targetId = args.sessionId
        ? (bindings.resolveRef(backend, dshSessionId, args.sessionId)?.sessionId || args.sessionId)
        : (dshSessionId ? bindings.get(backend, dshSessionId)?.sessionId : null)
      if (!targetId) throw new Error(`当前尚未接入 ${label} 会话，请先调用 ${attachToolName} 或指定 sessionId。`)
      const limit = Math.min(20, Math.max(1, Number(args.limit) || 5))
      const messages = await client.readHistory(targetId, limit)
      return formatHistoryMessages(label, targetId, messages)
    },
    presentCall: args => ({ card: 'generic', title: `读取本机 ${label} 会话历史`, kind: 'read', rawInput: args }),
  }))

  disposers.push(tools.register({
    name: sendToolName,
    description: `Send a prompt to the attached (or specified) local ${label} session. All approval requests and user questions are forwarded through DSH native approval/questions (including Feishu/IM cards).`,
    parameters: {
      prompt: { type: 'string', required: true, description: `Task or follow-up message to send into the ${label} session.` },
      sessionId: { type: 'string', description: 'Optional explicit sessionId or list index. Defaults to the attached session.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const agent = exec.agent
      const dshSessionId = agent?.session?.id || ''
      const { cwd, mode, autoApprove } = resolveSessionContext(ctx, agent)
      let targetId
      let targetCwd = cwd
      if (args.sessionId) {
        const resolved = bindings.resolveRef(backend, dshSessionId, args.sessionId)
        targetId = resolved?.sessionId || args.sessionId
        if (resolved?.cwd) targetCwd = resolved.cwd
      } else if (dshSessionId) {
        const cur = bindings.get(backend, dshSessionId)
        if (cur) {
          targetId = cur.sessionId
          if (cur.cwd) targetCwd = cur.cwd
        }
      }

      const onApproval = makeApprovalHandler(ctx, agent, exec.signal, autoApprove)
      if (backend === 'agy') {
        const ensured = await client.ensureSession({ agySessionId: targetId, cwd: targetCwd })
        if (dshSessionId && !targetId) {
          bindings.set('agy', dshSessionId, { sessionId: ensured.agySessionId, title: '', cwd: targetCwd || '' })
        }
        const res = await client.runTurn({
          agySessionId: ensured.agySessionId,
          prompt: args.prompt,
          mode: 'default',
          signal: exec.signal,
          onPermission: onApproval,
          onQuestion: makeAgyQuestionHandler(ctx, agent, exec.signal),
        })
        return res.text || `（${label} 已完成，状态: ${res.stopReason}）`
      }

      if (!targetId) {
        throw new Error(`当前会话尚未接入任何 ${label} 会话。请先调用 ${listToolName} 和 ${attachToolName}，或在参数中指定 sessionId。`)
      }
      const approvalPolicy = autoApprove ? 'never' : 'on-request'
      const ensured = await client.ensureThread({ threadId: targetId, cwd: targetCwd, approvalPolicy, sandbox: mode })
      const res = await client.runTurn({
        threadId: ensured.threadId,
        prompt: args.prompt,
        cwd: targetCwd,
        approvalPolicy,
        signal: exec.signal,
        onApproval,
        onUserInput: makeCodexUserInputHandler(ctx, agent, exec.signal),
      })
      return res.text || `（${label} 已完成，状态: ${res.status}）`
    },
    presentCall: args => ({ card: 'generic', title: `向本机 ${label} 会话发送任务`, kind: 'execute', rawInput: args }),
  }))

  return disposers
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger || console
  const bindings = new BindingStore(config?.bindingsPath)
  const agyClient = new AgyAcpClient({
    agyBin: config?.agyBin || process.env.DSH_AGY_BIN || '',
    log: msg => logger.info?.(msg) ?? console.log(msg),
  })
  const codexClient = new CodexAppServerClient({
    codexBin: config?.codexBin || process.env.DSH_CODEX_BIN || '',
    log: msg => logger.info?.(msg) ?? console.log(msg),
  })

  // 1. Register both native LLM providers (`agy-bridge` + `codex-bridge`)
  ctx.llm.registerAdapter([AGY_PROVIDER_ID], new UnifiedBridgeAdapter({
    ctx,
    backend: 'agy',
    providerId: AGY_PROVIDER_ID,
    providerName: 'Antigravity Bridge (Local AGY)',
    modelPrefix: 'AGY',
    client: agyClient,
    bindings,
  }))
  ctx.llm.registerAdapter([CODEX_PROVIDER_ID], new UnifiedBridgeAdapter({
    ctx,
    backend: 'codex',
    providerId: CODEX_PROVIDER_ID,
    providerName: 'Codex Bridge (ChatGPT App)',
    modelPrefix: 'Codex',
    client: codexClient,
    bindings,
  }))

  // 2. Register `/agy` and `/codex` slash commands
  ctx.inject(['commands'], sub => {
    const commands = sub.get('commands')
    if (!commands?.register) return
    const d1 = registerBackendCommand(commands, {
      ctx, backend: 'agy', label: 'Antigravity (AGY)', providerId: AGY_PROVIDER_ID, client: agyClient, bindings,
    })
    const d2 = registerBackendCommand(commands, {
      ctx, backend: 'codex', label: 'ChatGPT / Codex', providerId: CODEX_PROVIDER_ID, client: codexClient, bindings,
    })
    return () => {
      if (typeof d1 === 'function') d1()
      if (typeof d2 === 'function') d2()
    }
  })

  // 3. Register all 8 native DSH tools (4 for AGY + 4 for Codex)
  ctx.inject(['tools'], sub => {
    const tools = sub.get('tools')
    if (!tools?.register) return
    const disposers = [
      ...registerBackendTools(tools, {
        ctx,
        backend: 'agy',
        label: 'Antigravity (AGY)',
        listToolName: 'agy_list_sessions',
        attachToolName: 'agy_attach_session',
        historyToolName: 'agy_read_history',
        sendToolName: 'agy_send_turn',
        client: agyClient,
        bindings,
      }),
      ...registerBackendTools(tools, {
        ctx,
        backend: 'codex',
        label: 'ChatGPT / Codex',
        listToolName: 'codex_list_threads',
        attachToolName: 'codex_attach_thread',
        historyToolName: 'codex_read_history',
        sendToolName: 'codex_send_turn',
        client: codexClient,
        bindings,
      }),
    ]
    return () => {
      for (const d of disposers) {
        if (typeof d === 'function') d()
      }
    }
  })

  ctx.on('dispose', () => {
    agyClient.dispose()
    codexClient.dispose()
  })
}
