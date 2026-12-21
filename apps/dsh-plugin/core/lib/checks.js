import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { CapabilityError } from '../../../../packages/protocol/manifest.js'
import { verifyRuntime } from './runtime.js'
import { satisfies } from '../../../../packages/protocol/semver.js'

const runFile = promisify(execFile)

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function executeTool(service, name, args, signal, purpose) {
  const callId = `dsh-cc-${purpose}-${randomUUID()}`
  if (typeof service.ctx.tools.setExecutor === 'function') {
    const response = await service.ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        name,
        arguments: JSON.stringify(args ?? {}),
        id: callId,
      }],
      signal,
    })
    return response?.results?.[0]?.result
  }
  return await service.ctx.tools.execute({
    name,
    arguments: args ?? {},
    callId,
    signal,
  })
}

async function probePythonExecutable(candidate) {
  const probe = await runFile(candidate, [
    '-s',
    '-c',
    'import json, sys, sysconfig; print(json.dumps({"python": sys.executable, "pythonPackages": sysconfig.get_path("purelib"), "version": "%d.%d.%d" % sys.version_info[:3]}))',
  ], {
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  })
  const parsed = JSON.parse(probe.stdout.trim())
  if (typeof parsed?.python !== 'string' || parsed.python === ''
    || typeof parsed?.pythonPackages !== 'string' || parsed.pythonPackages === ''
    || typeof parsed?.version !== 'string' || parsed.version === '') {
    throw new Error('Python 探测结果不完整')
  }
  return parsed
}

async function discoverFallbackPython() {
  const candidates = []
  const configured = String(process.env.DSH_PYTHON ?? '').trim()
  if (configured !== '') candidates.push(configured)
  const appDir = String(process.env.DSH_APP_DIR ?? '').trim()
  if (appDir !== '') {
    candidates.push(join(appDir, 'python', 'bin', process.platform === 'win32' ? 'python.exe' : 'python3'))
  }
  candidates.push(...(process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']))
  const seen = new Set()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    try {
      return await probePythonExecutable(candidate)
    } catch {
      // Try next candidate.
    }
  }
  return undefined
}

export async function workspaceDependencies(service) {
  let hostResult
  if (typeof service.ctx.tools?.execute === 'function') {
    try {
      hostResult = await executeTool(
        service,
        'load_workspace_dependencies',
        {},
        AbortSignal.timeout(30_000),
        'python',
      )
    } catch {
      hostResult = undefined
    }
  }
  if (hostResult?.isError !== true && typeof hostResult?.value?.python === 'string'
    && typeof hostResult?.value?.pythonPackages === 'string') {
    let pythonVersion
    try {
      const probe = await runFile(hostResult.value.python, ['-s', '-c',
        'import sys, json; print(json.dumps("%d.%d.%d" % sys.version_info[:3]))'], {
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      })
      pythonVersion = JSON.parse(probe.stdout.trim())
    } catch (error) {
      throw new CapabilityError('python-runtime-missing', `Python 解释器无法执行：${messageOf(error)}`)
    }
    return { ...hostResult.value, version: pythonVersion }
  }
  const fallback = await discoverFallbackPython()
  if (fallback !== undefined) return fallback
  if (typeof service.ctx.tools?.execute !== 'function') {
    throw new CapabilityError('python-runtime-missing', 'DSH 未提供 tools.execute，且未在环境中找到可用的 Python 3。')
  }
  throw new CapabilityError('python-runtime-missing', 'DSH 没有返回 Python 解释器与 pythonPackages，且未在环境中找到可用的 Python 3。')
}

export async function pythonImport(runtime, module) {
  if (typeof module !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.]*$/u.test(module)) {
    throw new CapabilityError('invalid-check', 'Python import 检查的模块名无效。')
  }
  const source = [
    'import importlib, importlib.metadata, json, sys',
    `module = importlib.import_module(${JSON.stringify(module)})`,
    'name = module.__name__.split(".")[0]',
    'try: version = importlib.metadata.version(name)',
    'except importlib.metadata.PackageNotFoundError: version = getattr(module, "__version__", None)',
    'print(json.dumps({"version": version, "origin": getattr(module, "__file__", None)}, ensure_ascii=False))',
  ].join('\n')
  try {
    const result = await runFile(runtime.python, ['-s', '-c', source], {
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    })
    return JSON.parse(result.stdout.trim())
  } catch (error) {
    throw new CapabilityError('python-check-failed', `Python 导入 ${module} 失败：${error?.stderr ?? messageOf(error)}`)
  }
}

export async function pythonKnownSafe(runtime, name) {
  if (name !== 'tabulate-table') {
    throw new CapabilityError('invalid-check', '未知的 Python 已知安全函数检查。')
  }
  try {
    const result = await runFile(runtime.python, ['-s', '-c', [
      'import json, tabulate',
      'print(tabulate.tabulate([["能力","状态"],["插件","已安装"],["技能","可使用"]], headers="firstrow", tablefmt="grid"))',
    ].join('\n')], {
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    })
    return result.stdout
  } catch (error) {
    throw new CapabilityError('python-check-failed', `已知安全 Python 函数检查失败：${messageOf(error)}`)
  }
}

export async function checkPluginBundle(service, item, entry) {
  const packageName = item.install?.packageName
  if (typeof packageName !== 'string' || packageName === '') {
    return { status: 'failed', detail: '插件检查缺少固定 packageName。' }
  }
  const manager = service.pluginManager()
  if (typeof manager?.listBundles !== 'function') {
    return { status: 'failed', detail: 'DSH 未提供 pluginManager.listBundles，无法检查插件运行态。' }
  }

  let bundles
  try {
    bundles = await manager.listBundles()
  } catch (error) {
    return { status: 'failed', detail: `读取插件清单失败：${messageOf(error)}` }
  }
  const bundle = Array.isArray(bundles)
    ? bundles.find(candidate => candidate?.name === packageName)
    : undefined
  if (bundle === undefined) {
    return { status: 'missing', detail: `DSH 插件清单中不存在 ${packageName}。` }
  }
  if (bundle.error !== undefined) {
    const code = typeof bundle.error?.code === 'string' ? bundle.error.code : 'unknown'
    return {
      status: 'failed',
      detail: `插件 ${packageName} 清单状态失败：${bundle.error.diagnostic ?? code}`,
    }
  }
  if (bundle.installed !== true || bundle.availability === 'missing') {
    return { status: 'missing', detail: `插件 ${packageName} 未安装或文件缺失。` }
  }
  if (bundle.version !== item.version) {
    return {
      status: 'failed',
      detail: `插件版本为 ${bundle.version ?? '未知'}，期望 ${item.version}。`,
    }
  }
  if (bundle.enabled !== true) {
    return { status: 'disabled', disabledBy: 'bundle', detail: `插件 ${packageName} 已在 DSH 中停用。` }
  }
  const rows = Array.isArray(bundle.rows) ? bundle.rows : []
  if (rows.length === 0) {
    return { status: 'failed', detail: `插件 ${packageName} 没有可检查的运行行。` }
  }
  if (typeof manager.listPlugins !== 'function') {
    return { status: 'failed', detail: 'DSH 未提供 pluginManager.listPlugins，无法确认插件已激活。' }
  }

  let plugins
  try {
    plugins = await manager.listPlugins()
  } catch (error) {
    return { status: 'failed', detail: `读取插件运行态失败：${messageOf(error)}` }
  }
  if (!Array.isArray(plugins)) {
    return { status: 'failed', detail: 'DSH pluginManager.listPlugins 未返回运行态列表。' }
  }
  for (const row of rows) {
    if (typeof row?.entryId !== 'string' || row.entryId === '') {
      return {
        status: 'restart-required',
        detail: `插件 ${packageName} 已保存，等待 Loader 启动运行行。`,
      }
    }
    const plugin = plugins.find(candidate => candidate?.entryId === row.entryId)
    if (plugin === undefined) {
      return {
        status: 'restart-required',
        detail: `插件 ${packageName} 的运行行尚未进入 Loader。`,
      }
    }
    if (plugin.enabled !== true) {
      return { status: 'disabled', disabledBy: 'row', detail: `插件 ${packageName} 的运行行已停用。` }
    }
    if (plugin.fiberPhase === 'failed') {
      return { status: 'failed', detail: `插件 ${packageName} 的运行行启动失败。` }
    }
    if (plugin.fiberPhase !== 'active') {
      return {
        status: 'restart-required',
        detail: `插件 ${packageName} 的运行态为 ${String(plugin.fiberPhase)}，等待激活。`,
      }
    }
  }
  if (entry.bundle?.application === 'restart-required') {
    entry.bundle = { ...entry.bundle, application: 'applied', restartReason: null }
  }
  return {
    status: 'ready',
    detail: `插件 ${packageName}@${item.version} 已安装并激活。`,
    checkedAt: new Date().toISOString(),
  }
}

export async function runDisabledChecks(service, item, entry) {
  if (item.type === 'plugin') {
    const health = await checkPluginBundle(service, item, entry)
    if (health.status === 'disabled' && health.disabledBy === 'bundle') return health
    if (health.status === 'missing') return health
    return {
      status: 'failed',
      detail: `账本记录为停用，但插件 ${item.install?.packageName ?? item.id} 在 DSH 中仍处于运行态。`,
    }
  }
  if (item.type === 'skill') {
    const disabledPath = join(service.home, 'skills-disabled', item.id, 'SKILL.md')
    const activePath = join(service.home, 'skills', item.id, 'SKILL.md')
    try {
      await readFile(disabledPath, 'utf8')
    } catch {
      try {
        await readFile(activePath, 'utf8')
      } catch {
        return { status: 'failed', detail: `技能 ${item.id} 的 SKILL.md 缺失。` }
      }
    }
    return { status: 'disabled', detail: `技能 ${item.id} 已停用，安装文件保留。` }
  }
  if (item.type === 'python') {
    try {
      const runtime = await stat(entry.runtimeRoot)
      if (!runtime.isDirectory()) throw new Error('not-directory')
    } catch {
      return { status: 'failed', detail: `Python 库 ${item.id} 的运行目录缺失。` }
    }
    if (typeof entry.pth === 'string') {
      try {
        await readFile(entry.pth, 'utf8')
        return { status: 'failed', detail: `Python 库 ${item.id} 的 .pth 仍然存在。` }
      } catch (error) {
        if (error?.code !== 'ENOENT') return { status: 'failed', detail: messageOf(error) }
      }
    }
    return { status: 'disabled', detail: `Python 库 ${item.id} 已停用，安装文件保留。` }
  }
  return { status: 'failed', detail: '该能力类型不支持停用检查。' }
}

export async function runCapabilityChecks(service, item, entry) {
  if (entry === undefined) return { status: 'failed', detail: '账本中没有该能力' }
  if (entry.manifest?.runtime) {
    try {
      await verifyRuntime(service.dataRoot, { ...item, runtime: entry.manifest.runtime }, entry.auxRuntime)
    } catch (error) {
      return { status: 'failed', detail: messageOf(error) }
    }
  }
  if (entry.enabled === false) return await runDisabledChecks(service, item, entry)
  if (!Array.isArray(item.checks) || item.checks.length === 0) {
    return { status: 'failed', detail: '本机账本缺少可执行检查声明，已保留安装文件。' }
  }
  for (const check of item.checks) {
    if (check.type === 'dependencies-ready') {
      for (const dep of item.dependencies ?? []) {
        const child = service.ledger.get(dep.id)
        if (!child || child.version !== dep.version || child.enabled === false
          || !['ready', 'restart-required'].includes(child.latestHealth?.status)) {
          return { status: 'failed', detail: '组合依赖未就绪：' + dep.id }
        }
        if (child.latestHealth.status === 'restart-required') {
          return { status: 'restart-required', detail: '组合依赖等待重启：' + dep.id }
        }
      }
      continue
    }
    if (!['plugin-bundle', 'skill-discovery', 'named-tool-readonly-call', 'python-import', 'python-function']
      .includes(check?.type)) {
      return { status: 'failed', detail: '本机账本包含不受支持的检查类型。' }
    }
    if (check.type === 'plugin-bundle') {
      const health = await checkPluginBundle(service, item, entry)
      if (health.status !== 'ready') return health
      continue
    }
    if (check.type === 'skill-discovery') {
      try {
        const checkedId = check.name ?? item.id
        const checkedEntry = service.ledger.get(checkedId) ?? entry
        await service.syncSkill({ ...checkedEntry, id: checkedId })
        const definition = await service.skillRegistry()?.get?.(checkedId, { signal: AbortSignal.timeout(3_000) })
        if (definition?.provider !== 'dsh-cc') {
          return { status: 'failed', detail: `技能 ${checkedId} 文件存在，但 DSH 尚未发现能力中心注册的版本` }
        }
        if (definition.invocation?.modelInvocable === false || definition.invocation?.userInvocable === false) {
          return { status: 'failed', detail: `技能 ${checkedId} 仍处于停用状态` }
        }
      } catch (error) {
        return { status: 'failed', detail: `技能发现失败：${messageOf(error)}` }
      }
    }
    if (check.type === 'named-tool-readonly-call') {
      if (typeof service.ctx.tools?.execute !== 'function') {
        return entry.bundle?.application === 'restart-required'
          ? { status: 'restart-required', detail: '插件已保存，DSH 尚未提供工具执行接口' }
          : { status: 'failed', detail: 'DSH 未提供工具执行接口' }
      }
      try {
        const result = await executeTool(
          service,
          check.tool,
          {},
          AbortSignal.timeout(20_000),
          'check',
        )
        if (result === undefined || result === null || result.isError !== false
          || !(Object.hasOwn(result, 'value')
            || (Array.isArray(result.content) && result.content.length > 0))) {
          if (entry.bundle?.application === 'restart-required') {
            return { status: 'restart-required', detail: `插件已保存，等待重启注册工具 ${check.tool}` }
          }
          return { status: 'failed', detail: `只读工具 ${check.tool} 未返回可证明成功的结果` }
        }
        if (entry.bundle?.application === 'restart-required') {
          entry.bundle = { ...entry.bundle, application: 'applied', restartReason: null }
        }
      } catch (error) {
        if (entry.bundle?.application === 'restart-required') {
          return { status: 'restart-required', detail: `插件已保存，工具 ${check.tool} 尚未在重启后注册` }
        }
        return { status: 'failed', detail: `只读工具 ${check.tool} 执行失败：${messageOf(error)}` }
      }
    }
    if (check.type === 'python-import' || check.type === 'python-function') {
      const moduleName = check.module ?? item.install?.module
      const runtime = entry.auxRuntime?.python ? { python: entry.auxRuntime.python } : await workspaceDependencies(service)
      const importResult = await pythonImport(runtime, moduleName)
      if (check.type === 'python-function') {
        const output = await pythonKnownSafe(runtime, check.name)
        if (!output.includes('能力') || !output.includes('状态')
          || !output.includes('插件') || !output.includes('技能')) {
          return { status: 'failed', detail: '已允许的 Python 函数检查没有返回预期表格' }
        }
      }
      if (check.version !== undefined) {
        const matched = /[<>=^~|\s]/u.test(check.version)
          ? (typeof importResult.version === 'string' && satisfies(importResult.version, check.version))
          : importResult.version === check.version
        if (!matched) {
          return { status: 'failed', detail: `Python 模块 ${moduleName ?? '未知'} 版本为 ${importResult.version}，期望 ${check.version}` }
        }
      }
    }
  }
  return { status: 'ready', detail: '自动检查通过', checkedAt: new Date().toISOString() }
}
