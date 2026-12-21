import { compareVersions } from '../../../../packages/protocol/semver.js'

const TYPE_LABELS = {
  skill: '技能',
  plugin: '插件',
  python: 'Python 库',
  composite: '能力包',
}

function localKeywordSearch(items, query) {
  const tokens = query
    .toLocaleLowerCase('zh-CN')
    .split(/[\s,，、/]+/u)
    .map(token => token.trim())
    .filter(Boolean)
  const scored = []
  for (const item of items) {
    if (item.hidden === true) continue
    const name = String(item.name ?? '').toLocaleLowerCase('zh-CN')
    const id = String(item.id ?? '').toLocaleLowerCase('zh-CN')
    const desc = String(item.description ?? '').toLocaleLowerCase('zh-CN')
    const usage = JSON.stringify(item.usage ?? '').toLocaleLowerCase('zh-CN')
    let score = 0
    for (const token of tokens) {
      if (id === token || name === token) score += 10
      else if (name.includes(token) || id.includes(token)) score += 5
      if (desc.includes(token)) score += 3
      if (usage.includes(token)) score += 1
    }
    if (score > 0) scored.push({ item, score })
  }
  scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name, 'zh-CN'))
  return scored.slice(0, 5).map(entry => entry.item)
}

function formatCapabilityLine(item, ledgerEntry, index) {
  const typeLabel = item.category === 'mcp' ? 'MCP' : (TYPE_LABELS[item.type] ?? item.type)
  let status = '未安装'
  if (ledgerEntry !== undefined) {
    if (ledgerEntry.enabled === false) {
      status = `已安装 v${ledgerEntry.version}（已停用）`
    } else if (compareVersions(item.version, ledgerEntry.version) > 0) {
      status = `已安装 v${ledgerEntry.version} → 可更新至 v${item.version}`
    } else {
      status = `已安装 v${ledgerEntry.version}`
    }
  }
  const desc = String(item.description ?? '').replace(/\s+/gu, ' ').trim().slice(0, 120)
  return `${index + 1}. **${item.name}** (\`${item.id}\` · ${typeLabel} · v${item.version} · ${status})\n   ${desc || '暂无说明'}`
}

export async function runFindCapabilityCommand(service, rawInput, signal) {
  const query = String(rawInput ?? '').trim()
  if (query === '') {
    return {
      kind: 'success',
      text: '用法：`/find-capability <任务描述或关键词>`\n示例：`/find-capability 处理 Word 和 Excel 文档`',
    }
  }

  const serverUrl = service.catalogSync?.source || service.defaultCatalogUrl || ''
  let catalog
  try {
    const inspected = await service.inspect(serverUrl)
    catalog = inspected.catalog
  } catch {
    catalog = service.mergedCatalog(undefined)
  }
  const visible = (catalog?.items ?? []).filter(item => item.hidden !== true && item.revoked !== true)
  if (visible.length === 0) {
    return {
      kind: 'success',
      text: '当前能力目录为空或暂未同步，请先在左侧「能力中心」中检查目录连接。',
    }
  }

  let matched = []
  let modeLabel = '关键词匹配'
  try {
    const aiResult = await service.aiSearch({ query, serverUrl, localOnly: serverUrl === '' }, signal)
    if (Array.isArray(aiResult?.ids) && aiResult.ids.length > 0) {
      const byId = new Map(visible.map(item => [item.id, item]))
      matched = aiResult.ids.map(id => byId.get(id)).filter(Boolean).slice(0, 5)
      if (matched.length > 0) modeLabel = 'AI 语义召回'
    }
  } catch {
    // Fall back to deterministic local keyword search when default model is unavailable.
  }

  if (matched.length === 0) {
    matched = localKeywordSearch(visible, query)
  }

  if (matched.length === 0) {
    return {
      kind: 'success',
      text: `未在能力目录中找到与「${query}」匹配的能力。\n你可以打开左侧「能力中心」浏览全部 ${visible.length} 项能力。`,
    }
  }

  const lines = matched.map((item, idx) => formatCapabilityLine(item, service.ledger.get(item.id), idx))
  return {
    kind: 'success',
    text: [
      `为「${query}」找到 ${matched.length} 项匹配能力（${modeLabel}）：`,
      '',
      ...lines,
      '',
      '打开左侧「能力中心」搜索能力名称即可一键安装、更新或试用（本结果不占用模型上下文）。',
    ].join('\n'),
  }
}

export function registerFindCapabilityCommand(ctx, service) {
  let commands
  try {
    commands = typeof ctx?.get === 'function' ? ctx.get('commands') : ctx?.commands
  } catch {
    return undefined
  }
  if (typeof commands?.register !== 'function') return undefined
  return ctx.effect(() => commands.register({
    name: 'find-capability',
    description: '在能力中心中搜索内网技能、插件、MCP 和能力包',
    input: { hint: '描述任务或关键词，例如：处理 Word 文档' },
    handler: async ({ rawInput, signal }) => await runFindCapabilityCommand(service, rawInput, signal),
  }), 'dsh-cc-core: /find-capability command')
}
