import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DEFAULT_PATH = join(homedir(), '.dsh', 'agy-bridge', 'bindings.json')

export class BindingStore {
  constructor(filePath = DEFAULT_PATH) {
    this.filePath = filePath
    this.bindings = new Map()
    this.lastList = new Map()
    this.#load()
  }

  #load() {
    try {
      if (!existsSync(this.filePath)) return
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (raw && typeof raw === 'object' && raw.bindings && typeof raw.bindings === 'object') {
        for (const [k, v] of Object.entries(raw.bindings)) {
          if (v && typeof v.agySessionId === 'string' && v.agySessionId.trim()) {
            this.bindings.set(k, {
              agySessionId: v.agySessionId.trim(),
              title: typeof v.title === 'string' ? v.title : '',
              cwd: typeof v.cwd === 'string' ? v.cwd : '',
              updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : Date.now(),
            })
          }
        }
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
      version: 1,
      bindings: Object.fromEntries(this.bindings.entries()),
    }
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.filePath)
    try { chmodSync(this.filePath, 0o600) } catch {}
  }

  get(dshSessionId) {
    return this.bindings.get(dshSessionId) ?? null
  }

  set(dshSessionId, entry) {
    const next = {
      agySessionId: String(entry.agySessionId).trim(),
      title: typeof entry.title === 'string' ? entry.title : '',
      cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
      updatedAt: Date.now(),
    }
    this.bindings.set(dshSessionId, next)
    this.#save()
    return next
  }

  delete(dshSessionId) {
    const existed = this.bindings.delete(dshSessionId)
    if (existed) this.#save()
    return existed
  }

  rememberList(sessionKey, sessions) {
    this.lastList.set(sessionKey || '__global__', sessions)
    this.lastList.set('__global__', sessions)
  }

  resolveSessionRef(sessionKey, ref) {
    const trimmed = String(ref ?? '').trim()
    if (!trimmed) return null
    const list = this.lastList.get(sessionKey || '__global__') ?? this.lastList.get('__global__') ?? []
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
