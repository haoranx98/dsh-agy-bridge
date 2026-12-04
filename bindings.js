import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DEFAULT_PATH = join(homedir(), '.dsh', 'agy-bridge', 'bindings.json')

export class BindingStore {
  constructor(filePath = DEFAULT_PATH) {
    this.filePath = filePath
    this.bindings = new Map() // `${backend}:${dshSessionId}` -> { sessionId, title, cwd, updatedAt }
    this.lastList = new Map() // `${backend}:${dshSessionId}` -> array
    this.#load()
  }

  #key(backend, dshSessionId) {
    return `${backend}:${dshSessionId}`
  }

  #load() {
    try {
      if (!existsSync(this.filePath)) return
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (!raw || typeof raw !== 'object' || !raw.bindings || typeof raw.bindings !== 'object') return

      for (const [k, v] of Object.entries(raw.bindings)) {
        if (!v || typeof v !== 'object') continue
        // Backwards compatible with v1 (keys without backend prefix, field `agySessionId`)
        const hasPrefix = k.startsWith('agy:') || k.startsWith('codex:')
        const key = hasPrefix ? k : `agy:${k}`
        const remoteId = typeof v.sessionId === 'string'
          ? v.sessionId.trim()
          : typeof v.agySessionId === 'string'
            ? v.agySessionId.trim()
            : typeof v.threadId === 'string'
              ? v.threadId.trim()
              : ''
        if (!remoteId) continue
        this.bindings.set(key, {
          sessionId: remoteId,
          title: typeof v.title === 'string' ? v.title : (typeof v.name === 'string' ? v.name : ''),
          cwd: typeof v.cwd === 'string' ? v.cwd : '',
          updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : Date.now(),
        })
      }
    } catch {
      // Ignore corrupt/missing store; start fresh.
    }
  }

  #save() {
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`
    const payload = {
      version: 2,
      bindings: Object.fromEntries(this.bindings.entries()),
    }
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.filePath)
    try { chmodSync(this.filePath, 0o600) } catch {}
  }

  get(backend, dshSessionId) {
    return this.bindings.get(this.#key(backend, dshSessionId)) ?? null
  }

  set(backend, dshSessionId, entry) {
    const next = {
      sessionId: String(entry.sessionId).trim(),
      title: typeof entry.title === 'string' ? entry.title : '',
      cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
      updatedAt: Date.now(),
    }
    this.bindings.set(this.#key(backend, dshSessionId), next)
    this.#save()
    return next
  }

  delete(backend, dshSessionId) {
    const existed = this.bindings.delete(this.#key(backend, dshSessionId))
    if (existed) this.#save()
    return existed
  }

  rememberList(backend, dshSessionId, items) {
    this.lastList.set(this.#key(backend, dshSessionId || '__global__'), items)
    this.lastList.set(this.#key(backend, '__global__'), items)
  }

  resolveRef(backend, dshSessionId, ref) {
    const trimmed = String(ref ?? '').trim()
    if (!trimmed) return null
    const list = this.lastList.get(this.#key(backend, dshSessionId || '__global__'))
      ?? this.lastList.get(this.#key(backend, '__global__'))
      ?? []
    if (/^\d+$/.test(trimmed)) {
      const idx = Number(trimmed) - 1
      if (idx >= 0 && idx < list.length) return list[idx]
      return null
    }
    const exact = list.find(s => s.sessionId === trimmed || s.sessionId.startsWith(trimmed))
    if (exact) return exact
    return { sessionId: trimmed, title: '', cwd: '' }
  }
}
