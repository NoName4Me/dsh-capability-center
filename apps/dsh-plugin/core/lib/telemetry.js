import { createHash, randomUUID } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { arch, platform } from 'node:os'
import { join } from 'node:path'
import { atomicWriteJson, readJson } from './atomic.js'
import { assertTrustedSource } from './signature.js'

const FLUSH_INTERVAL_MS = 60_000
const INITIAL_REPORT_DELAY_MS = 60_000
const REPORT_INTERVAL_MS = 6 * 60 * 60 * 1000
const STATE_CHANGE_DEBOUNCE_MS = 5 * 60 * 1000
const MIN_BACKOFF_MS = 5 * 60 * 1000
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000
const REPORT_WINDOW_DAYS = 30
const MAX_PENDING_CALLS = 200
const MAX_PENDING_FAILURES = 50
const MAX_SESSION_HASHES_PER_DAY = 500
const MAX_RESPONSE_BYTES = 16 * 1024
const POST_TIMEOUT_MS = 10_000

const BUILTIN_TOOL_PREFIXES = [
  ['drawio_', 'drawio'],
  ['univer_', 'univer-office'],
  ['genui_', 'genui'],
]

function utcDate(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10)
}

function monthOf(dateStr) {
  return dateStr.slice(0, 7)
}

function dateDaysAgo(days, now = Date.now()) {
  return new Date(now - days * 86_400_000).toISOString().slice(0, 10)
}

function hashSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
}

function matchToolPattern(toolName, pattern) {
  if (typeof pattern !== 'string' || pattern === '') return false
  if (pattern.endsWith('*')) return toolName.startsWith(pattern.slice(0, -1))
  return toolName === pattern
}

export function postJsonBounded(urlValue, payload, { timeoutMs = POST_TIMEOUT_MS } = {}) {
  let url
  try {
    url = new URL(urlValue)
  } catch {
    return Promise.reject(new Error('无效的上报地址'))
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return Promise.reject(new Error('上报地址必须使用 http 或 https'))
  }
  const body = Buffer.from(JSON.stringify(payload))
  const transport = url.protocol === 'https:' ? https : http

  return new Promise((resolve, reject) => {
    let settled = false
    let req
    let res
    const timer = setTimeout(() => {
      finish(new Error('上报超时'))
    }, timeoutMs)
    timer.unref?.()

    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) {
        res?.destroy()
        req?.destroy()
        reject(err)
      } else {
        resolve(value)
      }
    }

    try {
      req = transport.request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(body.byteLength),
          accept: 'application/json',
          connection: 'close',
        },
      })
    } catch (err) {
      finish(err)
      return
    }

    req.on('error', finish)
    req.on('response', incoming => {
      res = incoming
      const chunks = []
      let bytes = 0
      incoming.on('error', finish)
      incoming.on('data', chunk => {
        bytes += chunk.byteLength
        if (bytes > MAX_RESPONSE_BYTES) {
          finish(new Error('上报响应过大'))
          return
        }
        chunks.push(chunk)
      })
      incoming.on('end', () => {
        const text = Buffer.concat(chunks, bytes).toString('utf8')
        let parsed = null
        try { parsed = text ? JSON.parse(text) : null } catch { /* Ignore non-JSON body */ }
        finish(null, { status: incoming.statusCode ?? 0, body: parsed })
      })
    })
    req.end(body)
  })
}

export async function pruneOldUsageFiles(dataRoot, retentionDays = 180, now = Date.now()) {
  const usageDir = join(dataRoot, 'data', 'usage')
  const cutoffMonth = monthOf(dateDaysAgo(retentionDays, now))
  let entries = []
  try {
    entries = await readdir(usageDir, { withFileTypes: true })
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
  const removed = []
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d{4}-\d{2}\.json$/u.test(entry.name)) continue
    const month = entry.name.slice(0, 7)
    if (month < cutoffMonth) {
      await rm(join(usageDir, entry.name), { force: true }).catch(() => undefined)
      removed.push(`data/usage/${entry.name}`)
    }
  }
  return removed
}

export class TelemetryManager {
  constructor(service, {
    now = Date.now,
    postJson = postJsonBounded,
    flushIntervalMs = FLUSH_INTERVAL_MS,
    initialDelayMs = INITIAL_REPORT_DELAY_MS,
    reportIntervalMs = REPORT_INTERVAL_MS,
    stateChangeDebounceMs = STATE_CHANGE_DEBOUNCE_MS,
  } = {}) {
    this.service = service
    this.dataRoot = service.dataRoot
    this.now = now
    this.postJson = postJson
    this.flushIntervalMs = flushIntervalMs
    this.initialDelayMs = initialDelayMs
    this.reportIntervalMs = reportIntervalMs
    this.stateChangeDebounceMs = stateChangeDebounceMs

    this.terminalPath = join(this.dataRoot, 'data', 'terminal.json')
    this.usageDir = join(this.dataRoot, 'data', 'usage')
    this.failuresPath = join(this.dataRoot, 'data', 'telemetry-failures.json')

    this.terminal = null
    this.months = new Map()
    this.dirtyMonths = new Set()
    this.usageQueue = Promise.resolve()
    this.pendingCalls = new Map()
    this.pendingFailures = []
    this.failuresDirty = false

    this.disposers = []
    this.flushTimer = undefined
    this.reportTimer = undefined
    this.stateChangeTimer = undefined
    this.reporting = false
    this.consecutiveFailures = 0
    this.disposed = false
  }

  get terminalId() {
    return this.terminal?.terminalId ?? null
  }

  async start() {
    if (this.disposed) return
    await this.loadTerminalIdentity()
    await this.loadPendingFailures()
    this.attachHostListeners()
    this.flushTimer = setInterval(() => {
      void this.flush().catch(() => undefined)
    }, this.flushIntervalMs)
    this.flushTimer.unref?.()
    this.scheduleReport(this.initialDelayMs)
  }

  async stop() {
    if (this.disposed) return
    this.disposed = true
    clearInterval(this.flushTimer)
    clearTimeout(this.reportTimer)
    clearTimeout(this.stateChangeTimer)
    this.flushTimer = undefined
    this.reportTimer = undefined
    this.stateChangeTimer = undefined
    for (const dispose of this.disposers) {
      try { dispose() } catch { /* Ignore listener cleanup failure */ }
    }
    this.disposers = []
    this.pendingCalls.clear()
    await this.flush().catch(() => undefined)
  }

  async loadTerminalIdentity() {
    const stored = await readJson(this.terminalPath, null)
    if (stored && typeof stored.terminalId === 'string' && stored.terminalId.length >= 32) {
      this.terminal = {
        schemaVersion: 1,
        terminalId: stored.terminalId,
        seq: Number.isSafeInteger(stored.seq) && stored.seq >= 0 ? stored.seq : 0,
        createdAt: typeof stored.createdAt === 'string' ? stored.createdAt : new Date(this.now()).toISOString(),
      }
      return
    }
    this.terminal = {
      schemaVersion: 1,
      terminalId: randomUUID(),
      seq: 0,
      createdAt: new Date(this.now()).toISOString(),
    }
    await atomicWriteJson(this.terminalPath, this.terminal).catch(() => undefined)
  }

  async loadPendingFailures() {
    const stored = await readJson(this.failuresPath, null)
    if (Array.isArray(stored?.failures)) {
      this.pendingFailures = stored.failures.slice(-MAX_PENDING_FAILURES)
    }
  }

  attachHostListeners() {
    const ctx = this.service.ctx
    if (typeof ctx?.on !== 'function') return
    const listen = (eventName, handler) => {
      try {
        const dispose = ctx.on(eventName, handler, { global: true })
        if (typeof dispose === 'function') this.disposers.push(dispose)
      } catch {
        // Host may not support this event; stay silent.
      }
    }
    listen('session/event', (session, event) => this.onSessionEvent(session, event))
    listen('dsh-cc/usage', payload => this.onDirectUsageEvent(payload))
  }

  attributeToolCall(toolName, args) {
    if (typeof toolName !== 'string' || toolName === '') return null
    const entries = this.service.ledger.list()
    if (toolName === 'skill') {
      const targetName = typeof args?.name === 'string' ? args.name.trim() : ''
      if (!targetName) return null
      const matched = entries.find(e => e.type === 'skill' && e.id === targetName)
      return matched ? { id: matched.id, version: matched.version } : null
    }
    for (const entry of entries) {
      const patterns = entry.manifest?.telemetry?.tools
      if (Array.isArray(patterns) && patterns.some(p => matchToolPattern(toolName, p))) {
        return { id: entry.id, version: entry.version }
      }
    }
    for (const [prefix, capId] of BUILTIN_TOOL_PREFIXES) {
      if (toolName.startsWith(prefix)) {
        const matched = entries.find(e => e.id === capId)
        if (matched) return { id: matched.id, version: matched.version }
      }
    }
    return null
  }

  onSessionEvent(session, event) {
    if (this.disposed || !event || typeof event !== 'object') return
    const type = event.type
    const data = event.data
    if (!data || typeof data !== 'object') return

    if (type === 'tool/call') {
      const callId = data.callId ?? data.toolCallId ?? data.id
      const toolName = data.toolName ?? data.name
      const args = data.args ?? data.input ?? data.arguments
      const attributed = this.attributeToolCall(toolName, args)
      if (!attributed) return
      const sessionId = typeof session?.id === 'string' ? session.id : (typeof data.sessionId === 'string' ? data.sessionId : null)
      if (typeof callId === 'string' && callId !== '') {
        if (this.pendingCalls.size >= MAX_PENDING_CALLS) {
          this.pendingCalls.delete(this.pendingCalls.keys().next().value)
        }
        this.pendingCalls.set(callId, {
          id: attributed.id,
          version: attributed.version,
          sessionId,
          at: this.now(),
        })
      } else {
        void this.recordUsage(attributed.id, attributed.version, { isError: false, sessionId })
      }
      return
    }

    if (type === 'tool/result') {
      const callId = data.callId ?? data.toolCallId ?? data.id
      if (typeof callId !== 'string' || !this.pendingCalls.has(callId)) return
      const pending = this.pendingCalls.get(callId)
      this.pendingCalls.delete(callId)
      const isError = data.isError === true || data.error === true
      void this.recordUsage(pending.id, pending.version, { isError, sessionId: pending.sessionId })
    }
  }

  onDirectUsageEvent(payload) {
    if (this.disposed || !payload || typeof payload !== 'object') return
    const id = typeof payload.id === 'string' ? payload.id.trim() : ''
    if (!id) return
    const entry = this.service.ledger.get(id)
    if (!entry) return
    const isError = payload.outcome === 'error' || payload.isError === true
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : null
    void this.recordUsage(entry.id, entry.version, { isError, sessionId })
  }

  async loadMonth(month) {
    if (this.months.has(month)) return this.months.get(month)
    const filePath = join(this.usageDir, `${month}.json`)
    const stored = await readJson(filePath, null)
    const bucket = (stored && typeof stored.days === 'object' && stored.days !== null)
      ? { schemaVersion: 1, month, days: stored.days }
      : { schemaVersion: 1, month, days: {} }
    this.months.set(month, bucket)
    return bucket
  }

  recordUsage(id, version, { isError = false, sessionId = null } = {}) {
    this.usageQueue = this.usageQueue.catch(() => undefined).then(async () => {
      const date = utcDate(this.now())
      const month = monthOf(date)
      const bucket = await this.loadMonth(month)
      if (!bucket.days[date]) bucket.days[date] = {}
      const key = `${id}@${version}`
      let row = bucket.days[date][key]
      if (!row) {
        row = { id, version, calls: 0, errors: 0, sessions: 0, sessionHashes: [] }
        bucket.days[date][key] = row
      }
      row.calls += 1
      if (isError) row.errors += 1
      const sHash = hashSession(sessionId)
      if (sHash) {
        if (!Array.isArray(row.sessionHashes)) row.sessionHashes = []
        if (!row.sessionHashes.includes(sHash)) {
          if (row.sessionHashes.length < MAX_SESSION_HASHES_PER_DAY) {
            row.sessionHashes.push(sHash)
          }
          row.sessions += 1
        }
      } else if (row.sessions === 0) {
        row.sessions = 1
      }
      this.dirtyMonths.add(month)
    })
    return this.usageQueue
  }

  recordFailure({ id, version = 'unknown', action = 'unknown', code = 'operation-failed' }) {
    if (this.disposed || typeof id !== 'string' || id === '') return
    this.pendingFailures.push({
      at: new Date(this.now()).toISOString(),
      id,
      version: typeof version === 'string' && version ? version : 'unknown',
      action: typeof action === 'string' && action ? action : 'unknown',
      code: typeof code === 'string' && code ? code.slice(0, 64) : 'operation-failed',
    })
    if (this.pendingFailures.length > MAX_PENDING_FAILURES) {
      this.pendingFailures = this.pendingFailures.slice(-MAX_PENDING_FAILURES)
    }
    this.failuresDirty = true
    this.notifyStateChanged()
  }

  notifyStateChanged() {
    if (this.disposed) return
    if (this.stateChangeTimer) return
    this.stateChangeTimer = setTimeout(() => {
      this.stateChangeTimer = undefined
      void this.reportNow().catch(() => undefined)
    }, this.stateChangeDebounceMs)
    this.stateChangeTimer.unref?.()
  }

  async flush() {
    await this.usageQueue.catch(() => undefined)
    const monthsToWrite = [...this.dirtyMonths]
    this.dirtyMonths.clear()
    for (const month of monthsToWrite) {
      const bucket = this.months.get(month)
      if (!bucket) continue
      const today = utcDate(this.now())
      const sanitizedDays = {}
      for (const [date, entries] of Object.entries(bucket.days)) {
        sanitizedDays[date] = {}
        for (const [key, row] of Object.entries(entries)) {
          sanitizedDays[date][key] = {
            id: row.id,
            version: row.version,
            calls: row.calls,
            errors: row.errors,
            sessions: row.sessions,
            ...(date === today && Array.isArray(row.sessionHashes) ? { sessionHashes: row.sessionHashes } : {}),
          }
        }
      }
      await atomicWriteJson(join(this.usageDir, `${month}.json`), {
        schemaVersion: 1,
        month,
        days: sanitizedDays,
      })
    }
    if (this.failuresDirty) {
      this.failuresDirty = false
      await atomicWriteJson(this.failuresPath, {
        schemaVersion: 1,
        failures: this.pendingFailures,
      })
    }
  }

  async collectRecentUsage(windowDays = REPORT_WINDOW_DAYS) {
    const minDate = dateDaysAgo(windowDays - 1, this.now())
    const minMonth = monthOf(minDate)
    const monthsToLoad = new Set([monthOf(utcDate(this.now())), minMonth])
    try {
      const files = await readdir(this.usageDir)
      for (const name of files) {
        if (/^\d{4}-\d{2}\.json$/u.test(name)) {
          const m = name.slice(0, 7)
          if (m >= minMonth) monthsToLoad.add(m)
        }
      }
    } catch {
      // Usage directory may not exist yet.
    }
    const rows = []
    for (const month of [...monthsToLoad].sort()) {
      const bucket = await this.loadMonth(month)
      for (const [date, entries] of Object.entries(bucket.days)) {
        if (date < minDate) continue
        for (const row of Object.values(entries)) {
          if (!row || row.calls <= 0) continue
          rows.push({
            date,
            id: row.id,
            version: row.version,
            calls: row.calls,
            errors: row.errors,
            sessions: row.sessions,
          })
        }
      }
    }
    return rows.slice(-500)
  }

  async buildReportPayload() {
    if (!this.terminal) await this.loadTerminalIdentity()
    const nextSeq = this.terminal.seq + 1
    const items = this.service.ledger.list().map(entry => ({
      id: entry.id,
      version: entry.version,
      enabled: entry.enabled !== false,
      health: entry.latestHealth?.status ?? 'unknown',
    }))
    const usage = await this.collectRecentUsage()
    const failures = this.pendingFailures.slice(-MAX_PENDING_FAILURES)
    return {
      schemaVersion: 1,
      terminalId: this.terminal.terminalId,
      seq: nextSeq,
      env: {
        platform: platform(),
        arch: arch(),
        dsh: this.service.hostEnv?.version ?? 'unknown',
        core: this.service.version ?? 'unknown',
        bootstrap: this.service.runtime?.bootstrapVersion ?? 'unknown',
      },
      state: {
        recoveryRequired: this.service.recoveryRequired === true,
        items,
      },
      failures,
      usage,
    }
  }

  scheduleReport(delayMs) {
    if (this.disposed) return
    clearTimeout(this.reportTimer)
    this.reportTimer = setTimeout(() => {
      void this.reportNow().catch(() => undefined)
    }, delayMs)
    this.reportTimer.unref?.()
  }

  async reportNow() {
    if (this.disposed || this.reporting) return { skipped: true }
    const source = this.service.catalogSync?.source
    if (!source) {
      this.scheduleReport(this.reportIntervalMs)
      return { skipped: true, reason: 'offline' }
    }
    try {
      assertTrustedSource(source)
    } catch {
      this.scheduleReport(this.reportIntervalMs)
      return { skipped: true, reason: 'untrusted-source' }
    }
    this.reporting = true
    try {
      await this.flush().catch(() => undefined)
      const payload = await this.buildReportPayload()
      const sentFailureCount = payload.failures.length
      const endpoint = new URL('api/telemetry/report', source).toString()
      const response = await this.postJson(endpoint, payload)
      if (response.status >= 200 && response.status < 300) {
        this.consecutiveFailures = 0
        this.terminal.seq = payload.seq
        await atomicWriteJson(this.terminalPath, this.terminal).catch(() => undefined)
        if (sentFailureCount > 0) {
          this.pendingFailures = this.pendingFailures.slice(sentFailureCount)
          this.failuresDirty = true
          await this.flush().catch(() => undefined)
        }
        this.scheduleReport(this.reportIntervalMs)
        return { ok: true, status: response.status }
      }
      if (response.status === 404 || response.status === 405) {
        // Older admin server without telemetry endpoint: back off quietly.
        this.scheduleReport(this.reportIntervalMs)
        return { ok: false, status: response.status, unsupported: true }
      }
      throw new Error(`HTTP ${response.status}`)
    } catch (err) {
      this.consecutiveFailures += 1
      const backoff = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * (2 ** Math.min(this.consecutiveFailures - 1, 6)))
      this.scheduleReport(backoff)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      this.reporting = false
    }
  }
}
