import { randomUUID } from 'node:crypto'

export const inject = ['sessions', 'agents']

export const MAX_CONTINUATIONS = 5
export const MAX_LOOP_INTERVENTIONS = 5
export const DEFAULT_LOOP_INTERVENTIONS = 2
export const MAX_PAUSED_SESSIONS = 100
const MAX_RECENT_ACTIVITY = 30

export const SOURCE_KIND = 'dsh-cc-auto-continue'
export const LOOP_CANCEL_REASON = 'dsh-cc-auto-continue:repetition-loop'

export const CONTINUE_PROMPT = '请继续完成当前任务中尚未完成的工作。先检查现有结果和剩余步骤；已经完成的工具调用或有副作用的操作不要重复执行。只有确认仍缺少必要步骤时才继续执行，并在完成后简要说明实际结果。'
export const LOOP_TEXT_STEER_PROMPT = '系统检测到你在连续多个步骤中重复输出了几乎相同的内容且没有推进。请立刻停止重复，先明确当前卡住的具体原因，改用新的检查或执行方案推进剩余任务；如果任务已经完成或缺少必要信息，请直接给出结论或向用户说明。'
export const LOOP_STREAM_RECOVERY_PROMPT = '系统检测到上一轮输出陷入重复循环，已自动中止该次输出。请不要复读之前的内容，先核对当前实际进展，再换一种简洁直接的方式继续完成剩余任务；如果已无必要步骤，请直接汇报最终结果。'

export function buildToolLoopPrompt(toolName) {
  const safeName = isNonEmptyString(toolName) ? toolName.slice(0, 128) : '该工具'
  return `系统检测到你已连续多次以相同参数调用工具「${safeName}」并收到相同的报错。请停止重复相同的调用，先仔细阅读刚才的报错信息与工具参数要求，修正参数或改用其他可行方案继续完成任务；如果确实无法继续，请直接向用户说明阻塞原因。`
}

export const DEFAULT_TIMING = Object.freeze({
  transientMs: 5_000,
  throttledMs: 30_000,
  maxMs: 5 * 60_000,
  loopRecoveryMs: 1_500,
})

const TOOL_LOOP_THRESHOLD = 3
const TEXT_STEP_LOOP_THRESHOLD = 3
const MIN_STEP_TEXT_LENGTH = 16
const MAX_STREAM_BUFFER = 4_096
const REPETITION_TAIL_WINDOW = 2_400
const STREAM_CHECK_INTERVAL = 32
const MAX_REPETITION_PERIOD = 320

const TRANSIENT_CODES = new Set([
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
  'EMPTY_RESPONSE',
])

const PERMANENT_REASONS = new Map([
  ['AUTH', 'auth'],
  ['INVALID_CREDENTIAL', 'auth'],
  ['MISSING_CREDENTIAL', 'auth'],
  ['QUOTA', 'quota'],
  ['ACCOUNT_QUOTA', 'quota'],
  ['CONTEXT_WINDOW_EXCEEDED', 'context-window'],
  ['UNKNOWN_MODEL', 'unsupported-model'],
  ['MODEL_UNSUPPORTED', 'unsupported-model'],
])

const RELEVANT_SESSION_EVENTS = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'user/message',
  'developer/message',
  'system/message',
  'assistant/message',
  'assistant/attempt',
  'tool/call',
  'tool/result',
  'request/header',
  'request/context',
  'model/selection',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'agent/inbox/spliced',
])

const UNFINISHED_PROMISE = /(?:(?:让|讓)\s*(?:我|me)|(?:我|我们|我們)(?:现在|現在|接下来|接下來|马上|馬上|会|將|将|再|重新|继续|繼續|先)|(?:接下来|接下來|下一步)(?:我)?(?:会|將|将|需要|继续|繼續|开始|開始))(?:[^\n。！？；，,]{0,16}?)(?:先|再|重新|继续|繼續|重试|重試|尝试|嘗試|来|來|去|会|將|将|需要|开始|開始|检查|檢查|查看|确认|確認|补充|補充|修复|修復|重写|重寫|改写|改寫|运行|運行|执行|執行|读取|讀取|打开|打開|修改|处理|處理|创建|創建|导出|匯出|验证|驗證|试|試|写|寫|跑|看|查|完成|整理|生成|调用|調用|安装|安裝|配置|更新|提交|测试|測試|绘制|繪製|画|畫)/iu
const TOOL_ERROR_RETRY_PROMISE = /(?:重试|重試|再试|再試|换一种|換一種|换个|換個|改用|重新(?:调用|調用|尝试|嘗試|执行|執行|绘制|繪製|创建|創建|生成|构建|構建)|继续(?:尝试|嘗試|处理|處理|绘制|繪製|完成)|用更直接的方式)/iu
const GIVE_UP_CUE = /(?:无法|無法|不能|不再|停止|放弃|放棄|请您|请你|請您|請你|需要你|需要您|建议你|建議你|已经完成|已經完成|已完成|全部结束|全部結束)/u

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}

function isPositiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function copyTiming(overrides) {
  const transientMs = overrides.transientMs ?? DEFAULT_TIMING.transientMs
  const throttledMs = overrides.throttledMs ?? DEFAULT_TIMING.throttledMs
  const maxMs = overrides.maxMs ?? DEFAULT_TIMING.maxMs
  const loopRecoveryMs = overrides.loopRecoveryMs ?? Math.min(DEFAULT_TIMING.loopRecoveryMs, transientMs)
  if (!isPositiveFiniteNumber(transientMs)
    || !isPositiveFiniteNumber(throttledMs)
    || !isPositiveFiniteNumber(maxMs)
    || !isPositiveFiniteNumber(loopRecoveryMs)
    || transientMs > maxMs
    || throttledMs > maxMs
    || loopRecoveryMs > maxMs) {
    throw new TypeError('auto-continue timing values must be positive and bounded by maxMs')
  }
  return { transientMs, throttledMs, maxMs, loopRecoveryMs }
}

function createPluginMessage(text = CONTINUE_PROMPT) {
  const content = Object.freeze([
    Object.freeze({ type: 'text', text }),
  ])
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content,
    source: Object.freeze({ kind: SOURCE_KIND }),
  })
}

function isTopLevelSession(session) {
  const header = session?.header
  if (!isRecord(header) || header.origin === 'subagent') return false
  if (header.delegationDepth === undefined) return true
  return Number.isSafeInteger(header.delegationDepth) && header.delegationDepth === 0
}

function emptyInbox(agent) {
  const nextTurn = agent?.inbox?.nextTurn
  const nextStep = agent?.inbox?.nextStep
  return Array.isArray(nextTurn)
    && Array.isArray(nextStep)
    && nextTurn.length === 0
    && nextStep.length === 0
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
}

export function normalizeToolArguments(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  try {
    return canonicalJson(JSON.parse(trimmed)).slice(0, 2_048)
  } catch {
    return trimmed.replace(/\s+/gu, ' ').slice(0, 2_048)
  }
}

function extractMessageText(message) {
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [])
    .join('\n')
    .trim()
}

function normalizeErrorText(text) {
  if (!isNonEmptyString(text)) return 'error'
  const normalized = text.replace(/\s+/gu, ' ').trim().toLowerCase()
  return normalized === '' ? 'error' : normalized.slice(0, 256)
}

function normalizeStepText(text) {
  if (!isNonEmptyString(text)) return ''
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/\s+/gu, ' ')
    .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '')
    .toLowerCase()
    .slice(0, 1_024)
}

function isNearIdenticalStepText(left, right) {
  if (!isNonEmptyString(left) || !isNonEmptyString(right)) return false
  if (left === right) return true
  const shorter = left.length <= right.length ? left : right
  const longer = left.length <= right.length ? right : left
  if (shorter.length / longer.length < 0.9) return false
  return longer.startsWith(shorter) || longer.endsWith(shorter)
}

function countCodeFences(text) {
  const matches = text.match(/```/gu)
  return matches ? matches.length : 0
}

export function detectTextRepetition(rawText, { inCodeFence = false } = {}) {
  if (!isNonEmptyString(rawText)) return false
  const tail = rawText
    .slice(-REPETITION_TAIL_WINDOW)
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+/gu, ' ')
    .replace(/[ \t]+$/gu, '')
  const length = tail.length
  const minPeriod = inCodeFence ? 16 : 8
  const minTotalBase = inCodeFence ? 120 : 56
  if (length < minTotalBase) return false

  const minGlobalRepeats = inCodeFence ? 6 : 4
  const maxPeriod = Math.min(MAX_REPETITION_PERIOD, Math.floor(length / minGlobalRepeats))
  for (let period = minPeriod; period <= maxPeriod; period++) {
    const requiredRepeats = inCodeFence
      ? 6
      : period < 12
        ? 6
        : period < 16
          ? 5
          : 4
    if (period * requiredRepeats > length) continue
    // Fast O(1) tail filter before comparing full blocks.
    if (tail[length - 1] !== tail[length - 1 - period]
      || tail[length - 2] !== tail[length - 2 - period]) {
      continue
    }

    const unit = tail.slice(length - period)
    let matched = 1
    while (matched < requiredRepeats) {
      const start = length - period * (matched + 1)
      if (tail.slice(start, start + period) !== unit) break
      matched++
    }
    if (matched < requiredRepeats) continue

    const nonSpace = unit.replace(/\s+/gu, '')
    if (nonSpace.length === 0) continue
    const letters = nonSpace.match(/\p{L}/gu) ?? []
    if (letters.length < 4) continue
    const alnum = nonSpace.match(/[\p{L}\p{N}]/gu) ?? []
    const minAlnum = inCodeFence ? 10 : 6
    if (alnum.length < minAlnum) continue
    if (alnum.length / nonSpace.length < 0.45) continue
    if (new Set(alnum.map(char => char.toLowerCase())).size < 2) continue

    const cjkCount = (nonSpace.match(/\p{Script=Han}/gu) ?? []).length
    const minTotalLen = inCodeFence ? 120 : cjkCount >= 4 ? 56 : 64
    if (period * matched < minTotalLen) continue

    return true
  }
  return false
}

function isOwnLoopCancel(reason) {
  return reason?.kind === 'aborted'
    && reason?.reason?.kind === 'hook'
    && reason?.reason?.reason === LOOP_CANCEL_REASON
}

function classifyTurnEnd(reason, timing, lastAssistantText, { toolError = false } = {}) {
  if (reason?.kind === 'completed') {
    return unfinishedPromise(lastAssistantText, { toolError })
      ? { kind: 'continuation', reason: 'unfinished-promise', delayMs: timing.transientMs }
      : null
  }
  if (reason?.kind === 'max-tokens') {
    return { kind: 'continuation', reason: 'max-tokens', delayMs: timing.transientMs }
  }
  if (['aborted', 'blocked', 'interrupted'].includes(reason?.kind)) return { kind: 'continuation', reason: reason.kind }
  const failure = reason?.error
  const status = failure?.status
  const retryAfter = failure?.providerRetryAfterMs
  if (reason?.kind !== 'error' || !isRecord(failure)
    || (status !== undefined && (!Number.isSafeInteger(status) || status < 100 || status > 599))
    || (retryAfter !== undefined && !isPositiveFiniteNumber(retryAfter))) {
    return { kind: 'continuation', reason: 'unknown-failure' }
  }
  let baseDelayMs
  if (TRANSIENT_CODES.has(failure.code) && !(status >= 400 && status < 500)) {
    baseDelayMs = timing.transientMs
  } else if (failure.code === 'RATE_LIMIT' && (status === undefined || status === 429)) {
    baseDelayMs = timing.throttledMs
  } else if (failure.code === 'SERVER' && (status === undefined || status >= 500)) {
    baseDelayMs = timing.throttledMs
  } else {
    return {
      kind: 'continuation',
      reason: status === 401 || status === 403 ? 'auth' : PERMANENT_REASONS.get(failure.code) ?? 'non-retryable',
    }
  }
  const delayMs = Math.max(baseDelayMs, retryAfter ?? 0)
  return delayMs > timing.maxMs
    ? { kind: 'continuation', reason: 'retry-after-too-long' }
    : { kind: 'continuation', reason: failure.code, delayMs }
}

function unfinishedPromise(text, { toolError = false } = {}) {
  if (!isNonEmptyString(text)) return false
  const tail = text.slice(-2_400).trim()
  if (tail === '' || /[?？]\s*$/u.test(tail)) return false
  const paragraphs = tail.split(/\n\s*\n/u)
  const finalParagraph = paragraphs.at(-1)?.trim()
  if (finalParagraph === undefined || finalParagraph === '') return false
  if (UNFINISHED_PROMISE.test(finalParagraph)) return true
  return toolError
    && !GIVE_UP_CUE.test(finalParagraph)
    && TOOL_ERROR_RETRY_PROMISE.test(finalParagraph)
}

function assistantText(event) {
  const message = event.data?.message
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return undefined
  const text = extractMessageText(message)
  return text === '' ? undefined : text.slice(-32_768)
}

function readPolicy(config) {
  const value = typeof config?.get === 'function' ? config.get() : config
  const max = value?.maxContinuations
  const maxLoop = value?.maxLoopInterventions
  return {
    enabled: value?.enabled !== false,
    maxContinuations: Number.isInteger(max) && max >= 1 && max <= MAX_CONTINUATIONS ? max : 1,
    loopGuardEnabled: value?.loopGuardEnabled !== false,
    maxLoopInterventions: Number.isInteger(maxLoop) && maxLoop >= 1 && maxLoop <= MAX_LOOP_INTERVENTIONS
      ? maxLoop
      : DEFAULT_LOOP_INTERVENTIONS,
    pausedSessions: new Set(Array.isArray(value?.pausedSessions) ? value.pausedSessions : []),
  }
}

function resetTurnTracking(state) {
  state.step = 0
  state.lastSteeredStep = undefined
  state.toolCalls.clear()
  state.callSignatures.clear()
  state.toolError = false
  state.toolOutcomeUncertain = false
  state.lastToolErrorSig = undefined
  state.toolErrorStreak = 0
  state.lastAssistantText = undefined
  state.lastAssistantNorm = undefined
  state.textStepStreak = 0
  state.stream = undefined
  state.pendingLoopCancel = undefined
}

export class AutoContinueController {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.timing = copyTiming(options.timing ?? {})
    this.setTimer = options.setTimeout ?? setTimeout
    this.clearTimer = options.clearTimeout ?? clearTimeout
    this.states = new Map()
    this.recent = []
    this.readConfig = options.readConfig ?? (() => undefined)
    this.disposers = []
    this.disposed = false

    this.listen('session/event', (session, event) => this.onSessionEvent(session, event))
    this.listen('agent/assistant-stream', payload => this.onAssistantStream(payload))
    this.listen('agent/status', payload => this.onAgentStatus(payload))
    this.listen('agent/inbox/inserted', payload => this.onInboxActivity(payload))
    this.listen('agent/inbox/claimed', payload => this.onInboxActivity(payload))
    this.listen('agent/inbox/discarded', payload => this.onInboxActivity(payload))
    this.listen('agent/disposed', ({ agent } = {}) => this.onAgentDisposed(agent))
    this.listen('session/disposed', session => this.onSessionDisposed(session))
  }

  listen(event, handler) {
    const dispose = this.ctx.on(event, handler, { global: true })
    if (typeof dispose === 'function') this.disposers.push(dispose)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.states.values()) this.clearPending(state)
    this.states.clear()
    for (const dispose of this.disposers.splice(0).reverse()) dispose()
  }

  eligiblePair(session, agent = this.ctx.agents.get(session?.id)) {
    if (this.disposed
      || !session
      || !isNonEmptyString(session.id)
      || this.ctx.sessions.get(session.id) !== session
      || !isTopLevelSession(session)
      || !agent
      || agent.id !== session.id
      || agent.session !== session
      || this.ctx.agents.get(session.id) !== agent) {
      return undefined
    }
    return { session, agent }
  }

  stateFor(session) {
    const pair = this.eligiblePair(session)
    if (pair === undefined) return undefined
    const current = this.states.get(session.id)
    if (current !== undefined) {
      if (current.session === session && current.agent === pair.agent) return current
      this.removeState(current)
    }
    const state = {
      session,
      agent: pair.agent,
      turn: undefined,
      step: 0,
      lastSteeredStep: undefined,
      chain: undefined,
      inputTurn: undefined,
      expectedMessageId: undefined,
      latestRelevantSeq: -1,
      toolCalls: new Set(),
      callSignatures: new Map(),
      toolError: false,
      toolOutcomeUncertain: false,
      lastToolErrorSig: undefined,
      toolErrorStreak: 0,
      lastAssistantText: undefined,
      lastAssistantNorm: undefined,
      textStepStreak: 0,
      stream: undefined,
      pendingLoopCancel: undefined,
      pending: undefined,
    }
    this.states.set(session.id, state)
    return state
  }

  stateForAgent(agent) {
    if (!agent) return undefined
    const state = this.states.get(agent.id)
    if (state === undefined) return undefined
    if (state.agent !== agent || state.session !== agent.session) {
      this.removeState(state)
      return undefined
    }
    return state
  }

  activity() {
    return this.recent.slice()
  }

  record(state, result, reason, attempt) {
    this.recent.unshift({ at: Date.now(), sessionId: state.session.id, result, reason, attempt })
    if (this.recent.length > MAX_RECENT_ACTIVITY) this.recent.pop()
  }

  policyBlock(state, chain) {
    const policy = readPolicy(this.readConfig())
    if (!policy.enabled) return 'disabled'
    if (policy.pausedSessions.has(state.session.id)) return 'session-paused'
    if (chain.attempts >= policy.maxContinuations) return 'limit'
    return undefined
  }

  loopPolicyBlock(state, chain) {
    const policy = readPolicy(this.readConfig())
    if (!policy.enabled) return 'disabled'
    if (!policy.loopGuardEnabled) return 'loop-guard-disabled'
    if (policy.pausedSessions.has(state.session.id)) return 'session-paused'
    if (chain.loopInterventions >= policy.maxLoopInterventions) return 'loop-limit'
    return undefined
  }

  pendingPolicyBlock(state, pending) {
    return pending.kind === 'loop-recovery'
      ? this.loopPolicyBlock(state, pending.chain)
      : this.policyBlock(state, pending.chain)
  }

  configurationChanged() {
    for (const state of this.states.values()) {
      if (state.pending === undefined) continue
      const reason = this.pendingPolicyBlock(state, state.pending)
      if (reason) this.clearPending(state, reason)
    }
  }

  clearPending(state, reason) {
    const pending = state.pending
    if (pending === undefined) return
    this.clearTimer(pending.timer)
    state.pending = undefined
    state.chain = undefined
    if (reason) {
      const nextAttempt = pending.kind === 'loop-recovery'
        ? pending.chain.loopInterventions + 1
        : pending.chain.attempts + 1
      this.record(state, 'cancelled', reason, nextAttempt)
    }
  }

  removeState(state) {
    this.clearPending(state, 'session-closed')
    if (this.states.get(state.session.id) === state) this.states.delete(state.session.id)
  }

  onSessionEvent(session, event) {
    if (this.disposed || !session || !event || !Number.isSafeInteger(event.seq)) return
    if (!RELEVANT_SESSION_EVENTS.has(event.type)) return
    const state = this.stateFor(session)
    if (state === undefined) return

    if (state.pending !== undefined && event.seq >= state.pending.afterRelevantSeq) {
      const settingsChanged = ['model/selection', 'permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type)
      this.clearPending(state, settingsChanged ? 'session-settings-changed' : 'session-activity')
    }
    state.latestRelevantSeq = event.seq

    switch (event.type) {
      case 'turn/start':
        this.onTurnStart(state, event)
        break
      case 'step/start':
        this.onStepStart(state, event)
        break
      case 'user/message':
        this.onUserMessage(state, event)
        break
      case 'tool/call':
        this.onToolCall(state, event)
        break
      case 'tool/result':
        this.onToolResult(state, event)
        break
      case 'assistant/message':
        this.onAssistantMessage(state, event)
        break
      case 'turn/end':
        this.onTurnEnd(state, event)
        break
      default:
        break
    }
  }

  onTurnStart(state, event) {
    const turn = event.data?.turn
    resetTurnTracking(state)
    if (!Number.isSafeInteger(turn) || turn <= 0) {
      state.turn = undefined
      state.toolOutcomeUncertain = true
      return
    }
    state.turn = turn
    state.inputTurn = undefined
  }

  onStepStart(state, event) {
    if (state.turn === undefined) return
    const step = event.data?.step
    if (Number.isSafeInteger(step) && step > 0) {
      state.step = step
    } else {
      state.step += 1
    }
  }

  onUserMessage(state, event) {
    const message = event.data
    if (state.turn === undefined || message?.role !== 'user'
      || !isNonEmptyString(message.id) || !Array.isArray(message.content)) return
    if (message.source?.kind === 'user') {
      state.chain = { attempts: 0, loopInterventions: 0 }
      state.expectedMessageId = undefined
      state.inputTurn = state.turn
      state.lastToolErrorSig = undefined
      state.toolErrorStreak = 0
      state.lastAssistantNorm = undefined
      state.textStepStreak = 0
    } else if (message.source?.kind === SOURCE_KIND && message.id === state.expectedMessageId) {
      state.expectedMessageId = undefined
      state.inputTurn = state.turn
    }
  }

  onToolCall(state, event) {
    if (state.turn === undefined) {
      state.toolOutcomeUncertain = true
      return
    }
    const data = event.data
    const turn = data?.turn
    const callId = data?.callId
    if (turn !== state.turn
      || !isNonEmptyString(callId)
      || !isNonEmptyString(data?.name)
      || typeof data?.arguments !== 'string') {
      state.toolOutcomeUncertain = true
      return
    }
    state.toolCalls.add(callId)
    state.callSignatures.set(callId, {
      name: data.name,
      argsNorm: normalizeToolArguments(data.arguments),
    })
  }

  onToolResult(state, event) {
    if (state.turn === undefined) {
      state.toolOutcomeUncertain = true
      return
    }
    const data = event.data
    const message = data?.message
    const callId = message?.toolCallId
    const valid = data?.turn === state.turn
      && Number.isSafeInteger(data?.step)
      && data.step > 0
      && isRecord(message)
      && message.role === 'tool'
      && isNonEmptyString(callId)
      && isRecord(message.source)
      && message.source.kind === 'tool'
      && message.source.callId === callId
      && Array.isArray(message.content)
      && (message.isError === undefined || typeof message.isError === 'boolean')
      && state.toolCalls.has(callId)
    if (!valid) {
      state.toolOutcomeUncertain = true
      return
    }
    state.toolCalls.delete(callId)
    const callInfo = state.callSignatures.get(callId)
    state.callSignatures.delete(callId)

    if (message.isError === true) {
      state.toolError = true
      if (callInfo !== undefined) {
        const errorSig = normalizeErrorText(extractMessageText(message))
        const signature = `${callInfo.name}\0${callInfo.argsNorm}\0${errorSig}`
        if (state.lastToolErrorSig === signature) {
          state.toolErrorStreak += 1
        } else {
          state.lastToolErrorSig = signature
          state.toolErrorStreak = 1
        }
        if (state.toolErrorStreak >= TOOL_LOOP_THRESHOLD) {
          state.toolErrorStreak = 0
          state.lastToolErrorSig = undefined
          this.interveneWithSteer(state, data.step, 'tool-error-loop', buildToolLoopPrompt(callInfo.name))
        }
      }
    } else {
      state.toolErrorStreak = 0
      state.lastToolErrorSig = undefined
    }
  }

  onAssistantMessage(state, event) {
    if (state.turn === undefined || event.data?.turn !== state.turn) {
      state.lastAssistantText = undefined
      return
    }
    const text = assistantText(event)
    state.lastAssistantText = text
    const norm = normalizeStepText(text)
    if (norm.length < MIN_STEP_TEXT_LENGTH) return

    if (isNearIdenticalStepText(state.lastAssistantNorm, norm)) {
      state.textStepStreak += 1
    } else {
      state.lastAssistantNorm = norm
      state.textStepStreak = 1
    }
    if (state.textStepStreak >= TEXT_STEP_LOOP_THRESHOLD) {
      state.textStepStreak = 0
      state.lastAssistantNorm = undefined
      const step = Number.isSafeInteger(event.data?.step) && event.data.step > 0 ? event.data.step : state.step
      this.interveneWithSteer(state, step, 'assistant-repetition-loop', LOOP_TEXT_STEER_PROMPT)
    }
  }

  onAssistantStream(payload) {
    if (this.disposed || !isRecord(payload)) return
    const { agent, frame } = payload
    const state = this.stateForAgent(agent)
    if (state === undefined || !isRecord(frame)) return

    if (frame.type === 'start') {
      state.stream = {
        attemptId: frame.attemptId,
        turn: frame.turn,
        step: frame.step,
        blocks: new Map(),
        triggered: false,
      }
      return
    }
    if (frame.type === 'end') {
      if (state.stream?.attemptId === frame.attemptId) state.stream = undefined
      return
    }
    if (frame.type !== 'chunk' || state.stream === undefined || state.stream.attemptId !== frame.attemptId) {
      return
    }
    if (state.stream.triggered) return
    if (state.turn === undefined || state.inputTurn !== state.turn || state.chain === undefined) return

    const chunk = frame.chunk
    if (!isRecord(chunk)
      || (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta')
      || !isNonEmptyString(chunk.text)) {
      return
    }

    const blockKey = `${chunk.type}:${Number.isSafeInteger(chunk.index) ? chunk.index : 0}`
    let entry = state.stream.blocks.get(blockKey)
    if (entry === undefined) {
      entry = { text: '', sinceCheck: 0, droppedFences: 0 }
      state.stream.blocks.set(blockKey, entry)
    }
    entry.text += chunk.text
    entry.sinceCheck += chunk.text.length
    if (entry.text.length > MAX_STREAM_BUFFER) {
      const cut = entry.text.length - MAX_STREAM_BUFFER
      entry.droppedFences += countCodeFences(entry.text.slice(0, cut))
      entry.text = entry.text.slice(cut)
    }

    if (entry.text.length < 56 || entry.sinceCheck < STREAM_CHECK_INTERVAL) return
    entry.sinceCheck = 0

    const inCodeFence = ((entry.droppedFences + countCodeFences(entry.text)) % 2) === 1
    if (!detectTextRepetition(entry.text, { inCodeFence })) return

    state.stream.triggered = true
    if (this.eligiblePair(state.session, state.agent) === undefined || !emptyInbox(state.agent)) {
      return
    }
    const blockReason = this.loopPolicyBlock(state, state.chain)
    if (blockReason) {
      this.record(state, 'skipped', blockReason)
      return
    }
    if (typeof state.agent.cancel !== 'function') {
      this.record(state, 'cancelled', 'cancel-failed', state.chain.loopInterventions + 1)
      return
    }

    state.pendingLoopCancel = { turn: state.turn, reason: 'stream-repetition-loop' }
    try {
      state.agent.cancel({ kind: 'hook', reason: LOOP_CANCEL_REASON })
    } catch {
      state.pendingLoopCancel = undefined
      this.record(state, 'cancelled', 'cancel-failed', state.chain.loopInterventions + 1)
    }
  }

  interveneWithSteer(state, step, reason, prompt) {
    if (this.disposed
      || state.turn === undefined
      || state.inputTurn !== state.turn
      || state.chain === undefined) {
      return
    }
    if (step !== undefined && state.lastSteeredStep === step) return
    if (this.eligiblePair(state.session, state.agent) === undefined || !emptyInbox(state.agent)) return

    const blockReason = this.loopPolicyBlock(state, state.chain)
    if (blockReason) {
      this.record(state, 'skipped', blockReason)
      return
    }
    if (typeof state.agent.steer !== 'function') {
      this.record(state, 'cancelled', 'send-failed', state.chain.loopInterventions + 1)
      return
    }

    const message = createPluginMessage(prompt)
    const attempt = ++state.chain.loopInterventions
    state.lastSteeredStep = step
    try {
      state.agent.steer(message)
      this.record(state, 'steered', reason, attempt)
    } catch {
      state.chain.loopInterventions -= 1
      this.record(state, 'cancelled', 'send-failed', attempt)
    }
  }

  onTurnEnd(state, event) {
    const turn = event.data?.turn
    const chain = state.inputTurn === turn && state.turn === turn ? state.chain : undefined
    const lastAssistantText = state.lastAssistantText
    const pendingLoopCancel = state.pendingLoopCancel?.turn === turn ? state.pendingLoopCancel : undefined
    const reason = event.data?.reason

    let outcome = null
    if (pendingLoopCancel !== undefined && isOwnLoopCancel(reason)) {
      outcome = {
        kind: 'loop-recovery',
        reason: pendingLoopCancel.reason,
        delayMs: this.timing.loopRecoveryMs,
        prompt: LOOP_STREAM_RECOVERY_PROMPT,
      }
    } else if (reason?.kind === 'completed'
      && chain !== undefined
      && readPolicy(this.readConfig()).loopGuardEnabled
      && detectTextRepetition(lastAssistantText, { inCodeFence: (countCodeFences(lastAssistantText ?? '') % 2) === 1 })) {
      outcome = {
        kind: 'loop-recovery',
        reason: 'text-repetition-loop',
        delayMs: this.timing.loopRecoveryMs,
        prompt: LOOP_STREAM_RECOVERY_PROMPT,
      }
    } else {
      outcome = classifyTurnEnd(reason, this.timing, lastAssistantText, { toolError: state.toolError })
    }

    const allowPriorToolError = outcome?.reason === 'unfinished-promise' || outcome?.kind === 'loop-recovery'
    const toolRisk = state.toolOutcomeUncertain
      || state.toolCalls.size > 0
      || (state.toolError && !allowPriorToolError)

    state.turn = undefined
    state.inputTurn = undefined
    state.expectedMessageId = undefined
    state.chain = undefined
    resetTurnTracking(state)
    if (chain === undefined) return

    if (outcome === null) return
    const policySkip = outcome.delayMs === undefined
      ? outcome.reason
      : outcome.kind === 'loop-recovery'
        ? this.loopPolicyBlock(state, chain)
        : this.policyBlock(state, chain)
    const skip = toolRisk ? 'tool-outcome' : policySkip
    if (skip) {
      this.record(state, 'skipped', skip)
      return
    }
    this.schedule(state, chain, outcome)
  }

  schedule(state, chain, outcome) {
    const pending = {
      session: state.session,
      agent: state.agent,
      chain,
      kind: outcome.kind ?? 'continuation',
      reason: outcome.reason,
      prompt: outcome.prompt ?? CONTINUE_PROMPT,
      afterRelevantSeq: state.latestRelevantSeq,
      timer: undefined,
    }
    pending.timer = this.setTimer(() => this.fire(pending), outcome.delayMs)
    state.pending = pending
  }

  fire(pending) {
    if (this.disposed) return
    const state = this.states.get(pending.session.id)
    if (state?.pending !== pending) return
    state.pending = undefined

    const nextAttempt = pending.kind === 'loop-recovery'
      ? pending.chain.loopInterventions + 1
      : pending.chain.attempts + 1
    const policyBlock = this.pendingPolicyBlock(state, pending)
    if (policyBlock) {
      this.record(state, 'cancelled', policyBlock, nextAttempt)
      return
    }
    if (this.eligiblePair(pending.session, pending.agent) === undefined
      || state.turn !== undefined
      || state.latestRelevantSeq !== pending.afterRelevantSeq
      || pending.agent.status !== 'idle'
      || !emptyInbox(pending.agent)) {
      this.record(state, 'cancelled', 'session-unavailable', nextAttempt)
      return
    }

    const message = createPluginMessage(pending.prompt)
    const attempt = pending.kind === 'loop-recovery'
      ? ++pending.chain.loopInterventions
      : ++pending.chain.attempts
    state.chain = pending.chain
    state.expectedMessageId = message.id
    try {
      pending.agent.followup(message)
      this.record(state, 'sent', pending.reason, attempt)
    } catch {
      state.chain = undefined
      state.expectedMessageId = undefined
      this.record(state, 'cancelled', 'send-failed', attempt)
    }
  }

  onAgentStatus({ agent, status } = {}) {
    const state = this.stateForAgent(agent)
    if (state !== undefined && status !== 'idle') this.clearPending(state, 'session-activity')
  }

  onInboxActivity({ agent } = {}) {
    const state = this.stateForAgent(agent)
    if (state !== undefined) this.clearPending(state, 'session-activity')
  }

  onAgentDisposed(agent) {
    const state = agent === undefined ? undefined : this.states.get(agent.id)
    if (state !== undefined && state.agent === agent) this.removeState(state)
  }

  onSessionDisposed(session) {
    const state = session === undefined ? undefined : this.states.get(session.id)
    if (state !== undefined && state.session === session) this.removeState(state)
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    const controller = new AutoContinueController(ctx)
    return () => controller.dispose()
  }, 'dsh-cc-auto-continue: session guard state machine')
}
