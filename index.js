import { BindingStore } from './bindings.js'
import { AgyAcpClient } from './agy-client.js'

export const name = 'dsh-agy-bridge'
export const PROVIDER_ID = 'agy-bridge'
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

function formatSessionList(sessions, attachedId) {
  if (!sessions.length) return '未找到本机 Antigravity (agy) 会话。'
  const lines = sessions.map((s, i) => {
    const mark = attachedId && s.sessionId === attachedId ? ' [当前已接入]' : ''
    const title = s.title || '(无标题)'
    const when = s.updatedAt ? new Date(s.updatedAt).toLocaleString('zh-CN', { hour12: false }) : ''
    const cwd = s.cwd ? `\n   目录: ${s.cwd}` : ''
    return `${i + 1}. ${title}${mark}\n   ID: ${s.sessionId}${when ? ` · ${when}` : ''}${cwd}`
  })
  return `本机 Antigravity (agy) 最近会话（共 ${sessions.length} 条）：\n\n${lines.join('\n\n')}\n\n发送 \`/agy attach <序号或ID>\` 即可介入并持久持有该会话；发 \`/agy new\` 可新建一个会话。`
}

function resolveSessionContext(ctx, agent) {
  try {
    const session = agent?.session
    const approvalSetting = session ? (ctx.approval?.overrideOf?.(session) ?? ctx.approval?.config?.policy ?? 'ask') : 'ask'
    const sandboxPolicy = session ? ctx.get?.('sandboxPolicy')?.resolve?.({ session }) : null
    const cwd = sandboxPolicy?.workspaceRoot || session?.cwd || undefined
    const autoApprove = approvalSetting === 'never'
    return { cwd, autoApprove }
  } catch {
    return { cwd: undefined, autoApprove: false }
  }
}

function makePermissionAndQuestionHandlers(ctx, agent, signal, autoApprove) {
  const onPermission = async ({ toolName, reason }) => {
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

  const onQuestion = async params => {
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

  return { onPermission, onQuestion }
}

class AgyBridgeAdapter {
  constructor(ctx, client, bindings) {
    this.ctx = ctx
    this.client = client
    this.bindings = bindings
    this.cachedModels = null
  }

  providerInfo() {
    return {
      id: PROVIDER_ID,
      name: 'Antigravity Bridge (Local AGY)',
    }
  }

  async listModels() {
    try {
      const models = await this.client.listModels()
      if (models.length) {
        this.cachedModels = models.map(m => ({
          id: m.id,
          name: `AGY · ${m.name}`,
          contextWindow: 200_000,
          maxOutputTokens: 32_768,
        }))
        return this.cachedModels
      }
    } catch {}
    if (this.cachedModels?.length) return this.cachedModels
    return [
      { id: 'default', name: 'AGY · 默认模型（跟随当前会话）', contextWindow: 200_000, maxOutputTokens: 32_768 },
    ]
  }

  async resolveModel(_provider, model) {
    const list = await this.listModels()
    const found = list.find(m => m.id === model)
    return found ?? {
      id: model || 'default',
      name: `AGY · ${model || 'default'}`,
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

    const sessionId = options.sessionId
    const agent = sessionId ? this.ctx.agents.get(sessionId) : null
    const { cwd, autoApprove } = resolveSessionContext(this.ctx, agent)

    const binding = sessionId ? this.bindings.get(sessionId) : null
    const ensured = await this.client.ensureSession({
      agySessionId: binding?.agySessionId,
      cwd: binding?.cwd || cwd,
    })

    if (sessionId && (!binding || binding.agySessionId !== ensured.agySessionId)) {
      this.bindings.set(sessionId, {
        agySessionId: ensured.agySessionId,
        title: binding?.title || '',
        cwd: binding?.cwd || cwd || '',
      })
    }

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

    const { onPermission, onQuestion } = makePermissionAndQuestionHandlers(this.ctx, agent, options.signal, autoApprove)

    const turnPromise = this.client.runTurn({
      agySessionId: ensured.agySessionId,
      prompt,
      model: options.model && options.model !== 'default' ? options.model : undefined,
      effort: options.reasoningEffort,
      mode: 'default',
      signal: options.signal,
      onDelta: delta => push({ type: 'text-delta', text: delta }),
      onReasoningDelta: delta => push({ type: 'reasoning-delta', text: delta }),
      onPermission,
      onQuestion,
    }).then(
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

    await turnPromise.catch(() => {})
    if (streamError) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'AGY_BRIDGE_ERROR',
            message: streamError instanceof Error ? streamError.message : String(streamError),
          },
        },
      }
      return
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger || console
  const bindings = new BindingStore()
  const client = new AgyAcpClient({
    agyBin: config?.agyBin || process.env.DSH_AGY_BIN || '',
    log: msg => logger.info?.(msg) ?? console.log(msg),
  })

  // 1. Register native LLM provider (`agy-bridge`)
  const adapter = new AgyBridgeAdapter(ctx, client, bindings)
  ctx.llm.registerAdapter([PROVIDER_ID], adapter)

  // 2. Register `/agy` slash command (works in Feishu and DSH Web)
  ctx.inject(['commands'], sub => {
    const commands = sub.get('commands')
    if (!commands?.register) return
    const dispose = commands.register({
      name: 'agy',
      description: '管理并接入本机 Antigravity (agy) 会话：/agy [list [关键词] | attach <序号或ID> | new | status | detach]',
      input: { hint: '[list [query] | attach <num|id> | new | status | detach]' },
      async handler(invocation) {
        const sessionId = invocation?.agent?.session?.id || invocation?.session?.id || invocation?.sessionId || ''
        const raw = (invocation?.rawInput ?? '').trim()
        const [subcmd = 'list', ...rest] = raw ? raw.split(/\s+/) : ['list']
        const arg = rest.join(' ').trim()

        if (subcmd === 'list' || subcmd === 'ls') {
          const sessions = await client.listSessions({ query: arg || undefined, limit: 15 })
          bindings.rememberList(sessionId, sessions)
          const cur = sessionId ? bindings.get(sessionId)?.agySessionId : null
          return { kind: 'success', text: formatSessionList(sessions, cur) }
        }

        if (subcmd === 'attach' || subcmd === 'use' || subcmd === 'resume') {
          if (!arg) {
            return { kind: 'error', text: '用法：/agy attach <序号或sessionId>（先发 /agy list 查看序号）' }
          }
          if (!sessionId) {
            return { kind: 'error', text: '无法识别当前 DSH 会话 ID，请在具体对话中执行。' }
          }
          const resolved = bindings.resolveSessionRef(sessionId, arg)
          if (!resolved) {
            return { kind: 'error', text: `未找到序号或 ID "${arg}"，请先运行 /agy list。` }
          }
          const ensured = await client.ensureSession({
            agySessionId: resolved.sessionId,
            cwd: resolved.cwd || undefined,
          })
          const saved = bindings.set(sessionId, {
            agySessionId: ensured.agySessionId,
            title: resolved.title || '',
            cwd: resolved.cwd || '',
          })
          return {
            kind: 'success',
            text: `已接入本机 Antigravity 会话：\n• 标题：${saved.title || '(无标题)'}\n• Session ID：${saved.agySessionId}${saved.cwd ? `\n• 目录：${saved.cwd}` : ''}\n\n切到 \`agy-bridge\` 模型即可直接在该会话持续工作，或让助手调用 \`agy_send_turn\` 下发任务。`,
          }
        }

        if (subcmd === 'new') {
          if (!sessionId) return { kind: 'error', text: '无法识别当前 DSH 会话 ID。' }
          const agent = ctx.agents.get(sessionId)
          const { cwd } = resolveSessionContext(ctx, agent)
          const ensured = await client.ensureSession({ cwd, forceNew: true })
          const saved = bindings.set(sessionId, {
            agySessionId: ensured.agySessionId,
            title: '',
            cwd: cwd || '',
          })
          return {
            kind: 'success',
            text: `已为当前会话新建并绑定 Antigravity 会话：\n• Session ID：${saved.agySessionId}${saved.cwd ? `\n• 目录：${saved.cwd}` : ''}`,
          }
        }

        if (subcmd === 'detach' || subcmd === 'unbind') {
          if (!sessionId) return { kind: 'error', text: '无法识别当前 DSH 会话 ID。' }
          const removed = bindings.delete(sessionId)
          return { kind: 'success', text: removed ? '已解除当前会话与 Antigravity 会话的绑定。' : '当前会话尚未绑定任何 Antigravity 会话。' }
        }

        if (subcmd === 'status') {
          const cur = sessionId ? bindings.get(sessionId) : null
          const bin = client.binPath || '(未找到)'
          const procInfo = client.isRunning ? `运行中 (PID ${client.pid})` : '待机（按需自动拉起）'
          return {
            kind: 'success',
            text: cur
              ? `AGY Bridge 状态：\n• 二进制：${bin}\n• ACP 进程：${procInfo}\n• 当前持有会话：${cur.title || '(无标题)'}\n• Session ID：${cur.agySessionId}${cur.cwd ? `\n• 目录：${cur.cwd}` : ''}`
              : `AGY Bridge 状态：\n• 二进制：${bin}\n• ACP 进程：${procInfo}\n• 当前尚未绑定 AGY 会话（发 /agy list 查看或 /agy new 新建）。`,
          }
        }

        return { kind: 'error', text: `未知子命令 "${subcmd}"。用法：/agy [list [关键词] | attach <序号或ID> | new | status | detach]` }
      },
    })
    return () => { if (typeof dispose === 'function') dispose() }
  })

  // 3. Register native DSH tools so ANY model can list, attach, and drive AGY sessions with Feishu approvals!
  ctx.inject(['tools'], sub => {
    const tools = sub.get('tools')
    if (!tools?.register) return
    const disposers = []

    disposers.push(tools.register({
      name: 'agy_list_sessions',
      description: 'List or search local Antigravity (agy) conversations so the user can pick one to attach and intervene in.',
      parameters: {
        query: { type: 'string', description: 'Optional keyword to filter by title, cwd, or sessionId.' },
        limit: { type: 'number', description: 'Maximum number of sessions to return (1-30, default 15).' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const sessionId = exec.agent?.session?.id || ''
        const limit = Math.min(30, Math.max(1, Number(args.limit) || 15))
        const sessions = await client.listSessions({ query: args.query, limit })
        bindings.rememberList(sessionId, sessions)
        const cur = sessionId ? bindings.get(sessionId)?.agySessionId : null
        return formatSessionList(sessions, cur)
      },
      presentCall: args => ({ card: 'generic', title: '列出本机 AGY 会话', kind: 'read', rawInput: args }),
    }))

    disposers.push(tools.register({
      name: 'agy_attach_session',
      description: 'Attach the current DSH / Feishu session to an existing local Antigravity (agy) session by index or sessionId, or create a new one when target is "new".',
      parameters: {
        target: { type: 'string', required: true, description: 'Session number (e.g. "1") from agy_list_sessions, full/prefix sessionId, or "new" to create a fresh session.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const sessionId = exec.agent?.session?.id || ''
        if (!sessionId) throw new Error('无法获取当前 DSH 会话 ID')
        if (String(args.target).trim().toLowerCase() === 'new') {
          const { cwd } = resolveSessionContext(ctx, exec.agent)
          const ensured = await client.ensureSession({ cwd, forceNew: true })
          const saved = bindings.set(sessionId, { agySessionId: ensured.agySessionId, title: '', cwd: cwd || '' })
          return JSON.stringify({ ok: true, created: true, attached: saved }, null, 2)
        }
        const resolved = bindings.resolveSessionRef(sessionId, args.target)
        if (!resolved) throw new Error(`未找到序号或 ID "${args.target}"，请先调用 agy_list_sessions。`)
        const ensured = await client.ensureSession({
          agySessionId: resolved.sessionId,
          cwd: resolved.cwd || undefined,
        })
        const saved = bindings.set(sessionId, {
          agySessionId: ensured.agySessionId,
          title: resolved.title || '',
          cwd: resolved.cwd || '',
        })
        return JSON.stringify({ ok: true, attached: saved }, null, 2)
      },
      presentCall: args => ({ card: 'generic', title: '接入本机 AGY 会话', kind: 'write', rawInput: args }),
    }))

    disposers.push(tools.register({
      name: 'agy_send_turn',
      description: 'Send a prompt to the attached (or specified) local Antigravity (agy) session via agy acp. All AGY permission requests and questions are forwarded through DSH native approval/questions (including Feishu cards).',
      parameters: {
        prompt: { type: 'string', required: true, description: 'Task or follow-up prompt to send to Antigravity.' },
        sessionId: { type: 'string', description: 'Optional explicit AGY sessionId or list index. Defaults to the attached session (auto-creates one if none attached).' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const agent = exec.agent
        const dshSessionId = agent?.session?.id || ''
        const { cwd, autoApprove } = resolveSessionContext(ctx, agent)

        let targetId
        let targetCwd = cwd
        if (args.sessionId) {
          const resolved = bindings.resolveSessionRef(dshSessionId, args.sessionId)
          targetId = resolved?.sessionId || args.sessionId
          if (resolved?.cwd) targetCwd = resolved.cwd
        } else if (dshSessionId) {
          const cur = bindings.get(dshSessionId)
          if (cur) {
            targetId = cur.agySessionId
            if (cur.cwd) targetCwd = cur.cwd
          }
        }

        const ensured = await client.ensureSession({
          agySessionId: targetId,
          cwd: targetCwd,
        })
        if (dshSessionId && !targetId) {
          bindings.set(dshSessionId, { agySessionId: ensured.agySessionId, title: '', cwd: targetCwd || '' })
        }

        const { onPermission, onQuestion } = makePermissionAndQuestionHandlers(ctx, agent, exec.signal, autoApprove)
        const result = await client.runTurn({
          agySessionId: ensured.agySessionId,
          prompt: args.prompt,
          mode: 'default',
          signal: exec.signal,
          onPermission,
          onQuestion,
        })
        return result.text || `（Antigravity 已完成，状态: ${result.stopReason}）`
      },
      presentCall: args => ({ card: 'generic', title: '向本机 AGY 会话发送任务', kind: 'execute', rawInput: args }),
    }))

    return () => {
      for (const d of disposers) {
        if (typeof d === 'function') d()
      }
    }
  })

  ctx.on('dispose', () => {
    client.dispose()
  })
}
