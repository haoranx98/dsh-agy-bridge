import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BindingStore } from '../bindings.js'
import { AgyAcpClient, parseAgyTranscriptJsonl, readAgySessionHistory } from '../agy-client.js'
import { CodexAppServerClient } from '../codex-client.js'
import {
  AGY_PROVIDER_ID,
  CODEX_PROVIDER_ID,
  apply,
  formatHistoryMessages,
  formatSessionList,
} from '../index.js'

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('BindingStore persists per-backend bindings, migrates v1, and resolves numeric/prefix refs', () => {
  const dir = makeTempDir('dsh-agy-bridge-bindings-')
  try {
    const file = join(dir, 'bindings.json')
    // Seed v1 format
    writeFileSync(file, JSON.stringify({
      version: 1,
      bindings: {
        'dsh-s1': { agySessionId: 'agy-legacy-1234', title: 'Legacy', cwd: '/tmp' },
      },
    }))

    const store = new BindingStore(file)
    assert.equal(store.get('agy', 'dsh-s1')?.sessionId, 'agy-legacy-1234')
    assert.equal(store.get('codex', 'dsh-s1'), null)

    store.set('codex', 'dsh-s1', { sessionId: 'codex-thread-9999', title: 'Codex Work', cwd: '/work' })
    const reloaded = new BindingStore(file)
    assert.equal(reloaded.get('agy', 'dsh-s1')?.sessionId, 'agy-legacy-1234')
    assert.equal(reloaded.get('codex', 'dsh-s1')?.sessionId, 'codex-thread-9999')

    reloaded.rememberList('codex', 'dsh-s1', [
      { sessionId: '01a1ea66-1111', title: 'First', cwd: '/a' },
      { sessionId: '01a1eb77-2222', title: 'Second', cwd: '/b' },
    ])
    assert.equal(reloaded.resolveRef('codex', 'dsh-s1', '2')?.sessionId, '01a1eb77-2222')
    assert.equal(reloaded.resolveRef('codex', 'dsh-s1', '01a1ea66')?.sessionId, '01a1ea66-1111')
    assert.equal(reloaded.delete('codex', 'dsh-s1'), true)
    assert.equal(reloaded.get('codex', 'dsh-s1'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseAgyTranscriptJsonl & readAgySessionHistory extract user/assistant turns cleanly', () => {
  const dir = makeTempDir('dsh-agy-bridge-hist-')
  try {
    const sessionId = 'sess-abc-123'
    const logDir = join(dir, sessionId, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const lines = [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nHello AGY\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>', created_at: '2026-12-04T00:00:00Z' }),
      JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'system noise' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Hi! Ready to help.', created_at: '2026-12-04T00:00:01Z' }),
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\nSecond turn\n</USER_REQUEST>', created_at: '2026-12-04T00:01:00Z' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Second reply.', created_at: '2026-12-04T00:01:02Z' }),
    ].join('\n')
    writeFileSync(join(logDir, 'transcript.jsonl'), lines)

    const all = parseAgyTranscriptJsonl(lines, 5)
    assert.equal(all.length, 4)
    assert.deepEqual(all.map(m => [m.role, m.text]), [
      ['user', 'Hello AGY'],
      ['assistant', 'Hi! Ready to help.'],
      ['user', 'Second turn'],
      ['assistant', 'Second reply.'],
    ])

    const recent1 = readAgySessionHistory(sessionId, 1, [dir])
    assert.equal(recent1.length, 2)
    assert.equal(recent1[0].text, 'Second turn')
    assert.equal(recent1[1].text, 'Second reply.')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AgyAcpClient handles initialize, session/list, session/resume, streaming deltas, approval, and question cards', async () => {
  const dir = makeTempDir('dsh-agy-mock-')
  try {
    const mockScript = join(dir, 'mock-agy.mjs')
    writeFileSync(mockScript, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const pending = new Map()
let nextServerId = 1000
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const askClient = (method, params) => new Promise(resolve => {
  const id = nextServerId++
  pending.set(id, resolve)
  send({ jsonrpc: '2.0', id, method, params })
})

rl.on('line', async line => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pending.get(msg.id)
    if (fn) { pending.delete(msg.id); fn(msg.result) }
    return
  }
  const { id, method, params } = msg
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  } else if (method === 'session/list') {
    send({ jsonrpc: '2.0', id, result: { sessions: [{ sessionId: 'agy-1', title: 'Existing AGY', cwd: '/proj', updatedAt: '2026-12-04T00:00:00Z' }] } })
  } else if (method === 'session/resume') {
    send({ jsonrpc: '2.0', id, result: { configOptions: [{ id: 'model', options: [{ value: 'gemini-4-neon-high', name: 'Gemini 4 Neon' }] }] } })
  } else if (method === 'session/prompt') {
    const perm = await askClient('session/request_permission', {
      sessionId: params.sessionId,
      toolCall: { toolCallId: 'tc_1', name: 'run_command', title: 'Run ls' },
      options: [
        { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'deny_1', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const q = await askClient('session/request_permission', {
      sessionId: params.sessionId,
      toolCall: { toolCallId: 'interaction_1', title: 'Pick env' },
      options: [
        { optionId: 'opt_a', name: 'Staging' },
        { optionId: 'opt_b', name: 'Prod' },
      ],
    })
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm=' + perm.outcome.optionId + ',q=' + q.outcome.optionId } } } })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
  }
})
`)
    chmodSync(mockScript, 0o755)

    const client = new AgyAcpClient({ agyBin: mockScript, spawnArgs: [] })
    try {
      const list = await client.listSessions()
      assert.equal(list.length, 1)
      assert.equal(list[0].sessionId, 'agy-1')

      const ensured = await client.ensureSession({ agySessionId: 'agy-1', cwd: '/proj' })
      assert.equal(ensured.resumed, true)

      const deltas = []
      const res = await client.runTurn({
        agySessionId: 'agy-1',
        prompt: 'hello',
        onDelta: d => deltas.push(d),
        onPermission: async req => {
          assert.equal(req.toolName, 'agy:run_command')
          return true
        },
        onQuestion: async () => 'opt_b',
      })
      assert.equal(res.text, 'perm=allow_1,q=opt_b')
      assert.equal(deltas.join(''), 'perm=allow_1,q=opt_b')
    } finally {
      client.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CodexAppServerClient handles thread/list, thread/resume, history, streaming, and command approval', async () => {
  const dir = makeTempDir('dsh-codex-mock-')
  try {
    const mockScript = join(dir, 'mock-codex.mjs')
    writeFileSync(mockScript, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const pending = new Map()
let nextServerId = 2000
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const askClient = (method, params) => new Promise(resolve => {
  const id = nextServerId++
  pending.set(id, resolve)
  send({ jsonrpc: '2.0', id, method, params })
})

rl.on('line', async line => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && msg.method === undefined) {
    const fn = pending.get(msg.id)
    if (fn) { pending.delete(msg.id); fn(msg.result) }
    return
  }
  if (msg.id === undefined) return
  const { id, method, params } = msg
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { userAgent: 'mock-codex' } })
  } else if (method === 'thread/list') {
    send({ jsonrpc: '2.0', id, result: { data: [{ id: 'thr-1', name: 'Docker Task', cwd: '/app', updatedAt: 1796310000 }] } })
  } else if (method === 'thread/resume') {
    send({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-1', name: 'Docker Task', cwd: '/app' } } })
  } else if (method === 'thread/turns/list') {
    send({ jsonrpc: '2.0', id, result: { data: [{ items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Check compose' }] }, { type: 'agentMessage', text: 'Looks good' }] }] } })
  } else if (method === 'turn/start') {
    send({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-1' } } })
    const approval = await askClient('item/commandExecution/requestApproval', { threadId: params.threadId, command: 'docker ps', cwd: '/app' })
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: params.threadId, turnId: 'turn-1', itemId: 'it-1', delta: 'decision=' + approval.decision } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'turn-1', status: 'completed' } } })
  }
})
`)
    chmodSync(mockScript, 0o755)

    const client = new CodexAppServerClient({ codexBin: mockScript, spawnArgs: [] })
    try {
      const threads = await client.listThreads()
      assert.equal(threads.length, 1)
      assert.equal(threads[0].sessionId, 'thr-1')

      const hist = await client.readHistory('thr-1', 5)
      assert.equal(hist.length, 2)
      assert.equal(hist[0].text, 'Check compose')
      assert.equal(hist[1].text, 'Looks good')

      const ensured = await client.ensureThread({ threadId: 'thr-1' })
      assert.equal(ensured.resumed, true)

      const res = await client.runTurn({
        threadId: 'thr-1',
        prompt: 'check containers',
        onApproval: async req => {
          assert.equal(req.toolName, 'codex:command')
          return true
        },
      })
      assert.equal(res.text, 'decision=accept')
    } finally {
      client.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply() registers both providers, /agy & /codex commands, and all 8 tools cleanly', () => {
  const dir = makeTempDir('dsh-agy-apply-')
  try {
    const providers = new Map()
    const commands = new Map()
    const tools = new Map()
    const disposers = []

    const ctx = {
      logger: { info() {} },
      llm: { registerAdapter(ids, adapter) { for (const id of ids) providers.set(id, adapter) } },
      agents: { get() { return null } },
      approval: { request: async () => 'allowed-once' },
      inject(deps, fn) {
        const sub = {
          get(key) {
            if (key === 'commands') return { register(def) { commands.set(def.name, def); return () => commands.delete(def.name) } }
            if (key === 'tools') return { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } }
            return null
          },
        }
        const d = fn(sub)
        if (typeof d === 'function') disposers.push(d)
      },
      on(ev, fn) { if (ev === 'dispose') disposers.push(fn) },
    }

    apply(ctx, { bindingsPath: join(dir, 'bindings.json') })

    assert.ok(providers.has(AGY_PROVIDER_ID))
    assert.ok(providers.has(CODEX_PROVIDER_ID))
    assert.deepEqual([...commands.keys()].sort(), ['agy', 'codex'])
    assert.deepEqual([...tools.keys()].sort(), [
      'agy_attach_session',
      'agy_list_sessions',
      'agy_read_history',
      'agy_send_turn',
      'codex_attach_thread',
      'codex_list_threads',
      'codex_read_history',
      'codex_send_turn',
    ])

    assert.match(formatSessionList('AGY', 'agy', [{ sessionId: 's1', title: 'Demo', cwd: '/x', updatedAt: '' }], 's1'), /当前已接入/)
    assert.match(formatHistoryMessages('AGY', 's1', [{ role: 'user', text: 'hi' }]), /👤 用户/)

    for (const d of disposers) d()
    assert.equal(commands.size, 0)
    assert.equal(tools.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
