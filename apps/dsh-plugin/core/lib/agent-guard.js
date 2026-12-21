import { CapabilityError } from '../../../../packages/protocol/manifest.js'

const RUNNING_STATUSES = new Set([
  'running',
  'streaming',
  'thinking',
  'tool_use',
  'tool-use',
  'busy',
  'executing',
])

const IDLE_STATUSES = new Set([
  'idle',
  'completed',
  'stopped',
  'error',
  'failed',
  'cancelled',
  'canceled',
  'disposed',
])

function readService(ctx, name) {
  if (!ctx || typeof ctx !== 'object') return undefined
  try {
    return typeof ctx.get === 'function' ? (ctx.get(name) ?? ctx[name]) : ctx[name]
  } catch {
    return undefined
  }
}

function agentIdOf(agent) {
  if (!agent || typeof agent !== 'object') return undefined
  if (typeof agent.id === 'string' && agent.id !== '') return agent.id
  if (typeof agent.sessionId === 'string' && agent.sessionId !== '') return agent.sessionId
  return undefined
}

function isAgentActive(agent, agentsService) {
  if (!agent || typeof agent !== 'object') return false
  if (agent.busy === true || agent.running === true || agent.turnInProgress === true) return true
  if (typeof agent.isRunning === 'function') {
    try {
      if (agent.isRunning() === true) return true
    } catch {
      // Ignore host-specific getter errors.
    }
  }
  const status = typeof agent.status === 'string'
    ? agent.status.toLowerCase()
    : typeof agent.state === 'string'
      ? agent.state.toLowerCase()
      : undefined
  if (status !== undefined && RUNNING_STATUSES.has(status)) return true
  if (typeof agentsService?.turnBoundaryOf === 'function' && agent.session !== undefined) {
    try {
      const boundary = agentsService.turnBoundaryOf(agent.session)
      if (boundary?.inTurn === true || boundary?.running === true || boundary?.active === true) {
        return true
      }
    } catch {
      // Ignore projection lookup errors.
    }
  }
  return false
}

export class RunningAgentTracker {
  constructor(ctx) {
    this.ctx = ctx
    this.runningIds = new Set()
    this.disposers = []
    this.attach()
  }

  attach() {
    let on
    try {
      on = typeof this.ctx?.on === 'function' ? this.ctx.on.bind(this.ctx) : undefined
    } catch {
      return
    }
    if (typeof on !== 'function') return
    try {
      const offStatus = on('agent/status', (payload) => {
        const id = agentIdOf(payload) ?? (typeof payload?.agentId === 'string' ? payload.agentId : undefined)
        const status = typeof payload === 'string'
          ? payload.toLowerCase()
          : typeof payload?.status === 'string'
            ? payload.status.toLowerCase()
            : typeof payload?.phase === 'string'
              ? payload.phase.toLowerCase()
              : undefined
        if (id === undefined || status === undefined) return
        if (RUNNING_STATUSES.has(status)) this.runningIds.add(id)
        else if (IDLE_STATUSES.has(status)) this.runningIds.delete(id)
      })
      if (typeof offStatus === 'function') this.disposers.push(offStatus)

      const offDisposed = on('agent/disposed', (agent) => {
        const id = agentIdOf(agent)
        if (id !== undefined) this.runningIds.delete(id)
      })
      if (typeof offDisposed === 'function') this.disposers.push(offDisposed)
    } catch {
      // Ignore strict Cordis contexts without event bus access.
    }
  }

  listRunning() {
    const active = new Set(this.runningIds)
    const agentsService = readService(this.ctx, 'agents')
    if (typeof agentsService?.list === 'function') {
      try {
        const listed = agentsService.list()
        if (Array.isArray(listed)) {
          const liveIds = new Set()
          for (const agent of listed) {
            const id = agentIdOf(agent)
            if (id !== undefined) liveIds.add(id)
            if (isAgentActive(agent, agentsService)) {
              active.add(id ?? 'active-agent')
            }
          }
          if (listed.length > 0) {
            for (const trackedId of [...this.runningIds]) {
              if (!liveIds.has(trackedId)) {
                this.runningIds.delete(trackedId)
                active.delete(trackedId)
              }
            }
          }
        }
      } catch {
        // Ignore unavailable agent list.
      }
    }
    const account = readService(this.ctx, 'account')
    if (typeof account?.hasRunningAccountTasks === 'function') {
      try {
        if (account.hasRunningAccountTasks() === true && active.size === 0) {
          active.add('account-task')
        }
      } catch {
        // Ignore account task probe errors.
      }
    }
    return [...active]
  }

  dispose() {
    for (const dispose of this.disposers) {
      try { dispose() } catch { /* Ignore teardown error. */ }
    }
    this.disposers = []
    this.runningIds.clear()
  }
}

export function detectRunningAgents(ctx, tracker) {
  if (tracker && typeof tracker.listRunning === 'function') {
    return tracker.listRunning()
  }
  const fallback = new RunningAgentTracker(ctx)
  try {
    return fallback.listRunning()
  } finally {
    fallback.dispose()
  }
}

export function assertNoRunningAgents(ctx, tracker, { force = false, actionLabel = '此操作' } = {}) {
  if (force === true) return
  const running = detectRunningAgents(ctx, tracker)
  if (running.length === 0) return
  throw Object.assign(
    new CapabilityError(
      'AGENTS_RUNNING',
      `当前有 ${running.length} 个对话任务正在运行，为避免中断执行已暂停${actionLabel}；请等待会话完成后重试。`,
      { runningAgents: running },
    ),
    { status: 409 },
  )
}
