import { readFile, readdir } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'

export const LEGACY_IDS = new Set(['report-format', 'dsh-local-sysinfo', 'python-tabulate'])
export const MAX_PROMPT_LENGTH = 4_000

export function samePath(left, right) {
  const a = resolve(String(left))
  const b = resolve(String(right))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function legacyManifest(type, id, version) {
  const descriptions = {
    'report-format': '报告格式',
    'dsh-local-sysinfo': '本机系统信息',
    'python-tabulate': 'Tabulate',
  }
  const name = descriptions[id] ?? id
  const common = {
    id,
    type,
    name,
    version,
    description: `从旧版能力中心检测到的 ${name} ${version}。`,
    compatibility: {},
    dependencies: [],
    usage: {
      steps: ['检查本机状态。', '需要时使用“检查与修复”。'],
      inputs: '按能力自身说明提供输入。',
      output: '能力自身输出。',
      example: '查看能力详情。',
    },
    trial: { prompt: `请检查已安装能力 ${name} 的可用状态，并告诉我可以如何使用。` },
    checks: type === 'skill'
      ? [{ type: 'skill-discovery', name: id }]
      : type === 'plugin'
        ? [{ type: 'named-tool-readonly-call', tool: 'get_local_system_info' }]
        : [{ type: 'python-import', module: 'tabulate', version }],
    legacy: true,
  }
  if (type === 'plugin') common.install = { packageName: id }
  if (type === 'python') common.install = { distribution: 'tabulate', module: 'tabulate', wheelTag: 'py3-none-any' }
  return common
}

export function localDisplayItem(entry) {
  const source = typeof entry.manifest === 'object' && entry.manifest !== null
    ? entry.manifest
    : {}
  const boundedText = (value, fallback, limit) =>
    typeof value === 'string' && value.trim() !== '' ? value.slice(0, limit) : fallback
  const dependencies = Array.isArray(source.dependencies)
    ? source.dependencies
      .filter(value => typeof value?.id === 'string' && typeof value?.version === 'string')
      .slice(0, 32)
      .map(value => ({ id: value.id, version: value.version }))
    : []
  const checks = Array.isArray(source.checks)
    ? source.checks.filter(value => typeof value?.type === 'string').slice(0, 8)
    : []
  const usage = typeof source.usage === 'object' && source.usage !== null
    ? {
        steps: Array.isArray(source.usage.steps)
          ? source.usage.steps.filter(value => typeof value === 'string').slice(0, 8)
          : [],
        inputs: boundedText(source.usage.inputs, '按能力自身说明提供输入。', 1_200),
        output: boundedText(source.usage.output, '能力自身输出。', 1_200),
        example: boundedText(source.usage.example, '查看能力详情。', 2_400),
      }
    : {
        steps: ['检查本机状态。', '需要时使用“检查与修复”。'],
        inputs: '按能力自身说明提供输入。',
        output: '能力自身输出。',
        example: '查看能力详情。',
      }
  const prompt = typeof source.trial?.prompt === 'string'
    && source.trial.prompt.trim() !== ''
    && source.trial.prompt.length <= MAX_PROMPT_LENGTH
    && !source.trial.prompt.includes('\0')
    ? source.trial.prompt
    : `请检查已安装能力 ${boundedText(source.name, entry.id, 100)} 的可用状态，并说明如何使用。`
  return {
    id: entry.id,
    type: entry.type,
    name: boundedText(source.name, entry.id, 100),
    version: entry.version,
    description: boundedText(source.description, '本机账本中的已安装能力。', 1_200),
    compatibility: {},
    dependencies,
    checks,
    usage,
    trial: { prompt },
    install: source.install,
    hidden: source.hidden === true,
    category: source.category === 'mcp' ? 'mcp' : undefined,
    legacy: entry.legacy === true,
    localOnly: true,
  }
}

export async function migrateLegacyState({ ctx, home, dataRoot, ledger }) {
  let legacyManagerEnabled = false
  try {
    const bundles = await ctx.pluginManager?.listBundles?.()
    legacyManagerEnabled = bundles?.some(bundle =>
      bundle.name === 'capability-center-demo' && (bundle.enabled === true || bundle.installed === true)) === true
  } catch {
    legacyManagerEnabled = false
  }
  const receiptsRoot = join(dataRoot, 'installed')
  let names = []
  try { names = await readdir(receiptsRoot) } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const name of names.filter(candidate => candidate.endsWith('.json'))) {
    const receiptId = basename(name, '.json')
    if (ledger.hasMigrationTombstone(receiptId)) continue
    if (ledger.get(receiptId) !== undefined) continue
    try {
      const receipt = JSON.parse(await readFile(join(receiptsRoot, name), 'utf8'))
      if (!LEGACY_IDS.has(receipt.id) || !['skill', 'python'].includes(receipt.type)) continue
      if (typeof receipt.version !== 'string' || typeof receipt.root !== 'string') continue
      const manifest = legacyManifest(receipt.type, receipt.id, receipt.version)
      let runtimeRoot
      let pythonPackages
      if (receipt.type === 'skill') {
        const skillsRoot = join(home, 'skills')
        if (!samePath(receipt.root, skillsRoot)) continue
        runtimeRoot = receipt.target ?? join(skillsRoot, receipt.id)
        if (receipt.target !== undefined && !samePath(receipt.target, runtimeRoot)) continue
        if (!isAbsolute(receipt.target ?? runtimeRoot)
          || !samePath(receipt.target ?? runtimeRoot, join(skillsRoot, receipt.id))) continue
      } else {
        const recordedPythonPackages = receipt.pythonPackages ?? receipt.root
        if (!isAbsolute(recordedPythonPackages)) continue
        if (receipt.pythonPackages !== undefined && !samePath(receipt.pythonPackages, receipt.root)) continue
        runtimeRoot = recordedPythonPackages
        pythonPackages = recordedPythonPackages
      }
      await ledger.setEntry({
        id: receipt.id,
        type: receipt.type,
        version: receipt.version,
        source: 'legacy-demo',
        manifest,
        ownedFiles: Array.isArray(receipt.records)
          ? receipt.records.map(record => ({
            ...record,
            path: record.path.startsWith(`${receipt.id}/`) ? record.path.slice(receipt.id.length + 1) : record.path,
          }))
          : [],
        runtimeRoot,
        pythonPackages,
        legacy: true,
        preexisting: false,
        rootInstalled: true,
        dependencyOwners: [],
        latestHealth: { status: 'unknown', detail: '旧版安装已导入，等待检查' },
        lastOperation: 'legacy-import',
      })
    } catch {
      // A corrupt old receipt stays untouched and is not adopted.
    }
  }
  if (ledger.get('dsh-local-sysinfo') === undefined) {
    try {
      const bundles = await ctx.pluginManager?.listBundles?.()
      if (bundles?.some(bundle => bundle.name === 'dsh-local-sysinfo' && bundle.installed)) {
        await ledger.setEntry({
          id: 'dsh-local-sysinfo',
          type: 'plugin',
          version: bundles.find(bundle => bundle.name === 'dsh-local-sysinfo').version ?? '1.0.0',
          source: 'legacy-demo',
          manifest: legacyManifest('plugin', 'dsh-local-sysinfo', '1.0.0'),
          artifacts: [],
          legacy: true,
          preexisting: true,
          rootInstalled: true,
          dependencyOwners: [],
          latestHealth: { status: 'unknown', detail: '旧版插件已从 DSH profile 导入' },
          lastOperation: 'legacy-import',
        })
      }
    } catch {
      // Profile inventory may be temporarily unavailable.
    }
  }
  return { legacyManagerEnabled }
}
