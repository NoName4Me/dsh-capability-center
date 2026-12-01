import type {
  ChatSnapshot,
  ToolCallBlock,
  ToolResultNode
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  UniverOperationName,
  UniverTurnData,
  UniverTurnMatch
} from './conversation/univer-turn-definition.ts'

/**
 * Reconstruct Univer operations from the public Chat snapshot.
 *
 * The Session's location-data projection is useful on newer hosts, but a
 * plugin cannot assume that its custom Turn Definition has already projected
 * the operation by the time the composer or Turn tail observes the event.
 * Chat exposes every settled tool root as stable public data, including the
 * paired call arguments on `ToolResultNode.call`. This fallback therefore
 * works on DSH 0.2.1-rc.2 without reaching into private conversation state.
 */
export function univerTurnsFromChat(
  snapshot: ChatSnapshot
): ReadonlyMap<number, UniverTurnData> {
  const operations = new Map<number, Map<string, ChatOperation>>()
  const visited = new Set<string>()
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== 'tool-call') continue
    const turn = turnOfLocation(node.location)
    if (turn === undefined) continue
    visitToolBlock(node.data.root, turn, operations, visited)
  }

  const turns = new Map<number, UniverTurnData>()
  for (const [turn, byCall] of operations) {
    const files = new Map<string, ChatOperation[]>()
    for (const operation of byCall.values()) {
      const entries = files.get(operation.file) ?? []
      entries.push(operation)
      files.set(operation.file, entries)
    }
    if (files.size > 0) {
      turns.set(turn, {
        files: [...files].map(([file, entries]) => ({
          file,
          operations: entries.map(({ phase, ...operation }) => ({ ...operation, phase }))
        }))
      })
    }
  }
  return turns
}

export function univerTurnFromChat(
  snapshot: ChatSnapshot,
  turn: number
): UniverTurnMatch | null {
  const files = univerTurnsFromChat(snapshot).get(turn)?.files
  return files === undefined || files.length === 0 ? null : { turn, files }
}

interface ChatOperation {
  readonly callId: string
  readonly name: UniverOperationName
  readonly action: string | null
  readonly file: string
  readonly worktreeId: string | null
  readonly unitId: string | null
  readonly phase: 'pending' | 'succeeded' | 'failed'
}

function visitToolBlock(
  block: ToolCallBlock,
  turn: number,
  operations: Map<number, Map<string, ChatOperation>>,
  visited: Set<string>
): void {
  if (visited.has(block.callId)) return
  visited.add(block.callId)
  const isResult = isToolResult(block)
  const name = operationName(isResult ? block.call?.name ?? block.name : block.name)
  if (name !== null) {
    const args = parseRecord(isResult ? block.call?.argsRaw : phaseArguments(block))
    const structured = isResult ? structuredResult(block) : null
    const file = stringField(structured, 'file') ?? stringField(args, 'file')
    if (file !== undefined) {
      const result = recordField(structured, 'result')
      const operation: ChatOperation = {
        callId: block.callId,
        name,
        action:
          stringField(result, 'action') ??
          stringField(args, 'action'),
        file,
        worktreeId:
          stringField(result, 'worktreeId') ??
          stringField(args, 'worktreeId'),
        unitId:
          stringField(result, 'unitId') ??
          stringField(args, 'unitId'),
        phase: !isResult ? 'pending' : block.isError ? 'failed' : 'succeeded'
      }
      const byCall = operations.get(turn) ?? new Map<string, ChatOperation>()
      byCall.set(operation.callId, operation)
      operations.set(turn, byCall)
    }
  }

  for (const child of block.subCalls) visitToolBlock(child, turn, operations, visited)
}

function phaseArguments(block: ToolCallBlock): string | undefined {
  return !isToolResult(block) && block.phase === 'start' ? block.argsRaw : undefined
}

function isToolResult(block: ToolCallBlock): block is ToolResultNode {
  return 'kind' in block && block.kind === 'tool-result'
}

function structuredResult(block: ToolResultNode): Record<string, unknown> | null {
  const text = block.content
    .flatMap((content) => content.type === 'text' ? [content.text] : [])
    .join('\n')
  const firstBrace = text.indexOf('{')
  return parseRecord(firstBrace === -1 ? undefined : text.slice(firstBrace))
}

function operationName(name: string | undefined): UniverOperationName | null {
  if (name === undefined || !name.startsWith('univer_')) return null
  const operation = name.slice('univer_'.length).replaceAll('_', '-')
  if (
    operation === 'new' ||
    operation === 'status' ||
    operation === 'worktree' ||
    operation === 'unit' ||
    operation === 'import' ||
    operation === 'inspect' ||
    operation === 'execute' ||
    operation === 'export' ||
    operation === 'lint' ||
    operation === 'screenshot' ||
    operation === 'print-pdf' ||
    operation === 'compile-svg'
  )
    return operation
  return null
}

function turnOfLocation(location: unknown): number | undefined {
  if (!isRecord(location)) return undefined
  if (location.kind !== 'turn' && location.kind !== 'step') return undefined
  const turn = location.turn
  return isRecord(turn) && Number.isSafeInteger(turn.turn) ? turn.turn : undefined
}

function parseRecord(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null
  try {
    const value = JSON.parse(text) as unknown
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function recordField(
  value: Record<string, unknown> | null,
  key: string
): Record<string, unknown> | null {
  const field = value?.[key]
  return isRecord(field) ? field : null
}

function stringField(
  value: Record<string, unknown> | null,
  key: string
): string | null | undefined {
  if (value === null || value[key] === undefined) return undefined
  return value[key] === null ? null : typeof value[key] === 'string' ? value[key] : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
