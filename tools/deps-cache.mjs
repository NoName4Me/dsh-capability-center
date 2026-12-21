import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultCacheRoot = join(root, '.cache', 'deps')

function cacheRoot() {
  const configured = String(process.env.CAPABILITY_CENTER_DEPS_CACHE ?? '').trim()
  return configured ? resolve(root, configured) : defaultCacheRoot
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function downloadAndVerify(url, expectedSha256, label) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) {
    throw new Error(`下载 ${label} 失败（HTTP ${response.status}）：${url}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (expectedSha256) {
    const actual = sha256Hex(bytes)
    if (actual !== expectedSha256) {
      throw new Error(`${label} SHA-256 校验失败：期望 ${expectedSha256}，实际 ${actual}`)
    }
  }
  return bytes
}

async function writeFileAtomic(target, bytes) {
  await mkdir(dirname(target), { recursive: true })
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temp, bytes)
  await rename(temp, target)
}

/**
 * Resolve a Python wheel from local cache or download + verify SHA-256.
 * Supports `CAPABILITY_CENTER_PYPI_WHEEL_BASE_URL` mirror override.
 */
export async function ensureWheel({ name, version, filename, url, sha256 }) {
  const cachedPath = join(cacheRoot(), 'wheels', filename)
  if (existsSync(cachedPath)) {
    const bytes = await readFile(cachedPath)
    if (!sha256 || sha256Hex(bytes) === sha256) {
      return { path: cachedPath, bytes, sha256: sha256Hex(bytes), cached: true }
    }
    await rm(cachedPath, { force: true })
  }
  const mirrorBase = String(process.env.CAPABILITY_CENTER_PYPI_WHEEL_BASE_URL ?? '').trim()
  const sourceUrl = mirrorBase
    ? `${mirrorBase.replace(/\/+$/u, '')}/${filename}`
    : url
  if (!sourceUrl) {
    throw new Error(`本地缓存缺少 wheel ${filename} 且未配置下载地址（${name}@${version}）。`)
  }
  const bytes = await downloadAndVerify(sourceUrl, sha256, `${name}@${version} (${filename})`)
  await writeFileAtomic(cachedPath, bytes)
  return { path: cachedPath, bytes, sha256: sha256Hex(bytes), cached: false }
}

/**
 * Resolve a Tesseract traineddata or license file from local cache or download + verify SHA-256.
 * Supports `CAPABILITY_CENTER_TESSDATA_BASE_URL` mirror override.
 */
export async function ensureTessdata({ version, filename, url, sha256 }) {
  const cachedPath = join(cacheRoot(), 'tessdata', version, filename)
  if (existsSync(cachedPath)) {
    const bytes = await readFile(cachedPath)
    if (!sha256 || sha256Hex(bytes) === sha256) {
      return { path: cachedPath, bytes, sha256: sha256Hex(bytes), cached: true }
    }
    await rm(cachedPath, { force: true })
  }
  const mirrorBase = String(process.env.CAPABILITY_CENTER_TESSDATA_BASE_URL ?? '').trim()
  const sourceUrl = mirrorBase
    ? `${mirrorBase.replace(/\/+$/u, '')}/${filename}`
    : url
  if (!sourceUrl) {
    throw new Error(`本地缓存缺少 tessdata/${version}/${filename} 且未配置下载地址。`)
  }
  const bytes = await downloadAndVerify(sourceUrl, sha256, `tessdata ${version}/${filename}`)
  await writeFileAtomic(cachedPath, bytes)
  return { path: cachedPath, bytes, sha256: sha256Hex(bytes), cached: false }
}

async function stripInstallHooks(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await stripInstallHooks(full)
    } else if (entry.isFile() && entry.name === 'package.json') {
      const pkg = JSON.parse(await readFile(full, 'utf8'))
      if (pkg.scripts && ('preinstall' in pkg.scripts || 'install' in pkg.scripts || 'postinstall' in pkg.scripts)) {
        delete pkg.scripts.preinstall
        delete pkg.scripts.install
        delete pkg.scripts.postinstall
        await writeFile(full, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
      }
    }
  }
}

function sameDependencies(actual, expected) {
  if (!actual || typeof actual !== 'object') return false
  const actualEntries = Object.entries(actual).sort(([a], [b]) => a.localeCompare(b))
  const expectedEntries = Object.entries(expected).sort(([a], [b]) => a.localeCompare(b))
  if (actualEntries.length !== expectedEntries.length) return false
  return actualEntries.every(([k, v], i) => expectedEntries[i][0] === k && expectedEntries[i][1] === v)
}

/**
 * Resolve bundled npm dependencies from `.cache/deps/npm/<cacheKey>/node_modules`.
 * When cache misses, runs `npm install --ignore-scripts --omit=dev` in a staging dir and strips install hooks.
 */
export async function ensureNpmRuntime(cacheKey, dependencies) {
  const targetDir = join(cacheRoot(), 'npm', cacheKey)
  const stampPath = join(targetDir, '.deps-stamp.json')
  const nodeModulesDir = join(targetDir, 'node_modules')
  if (existsSync(stampPath) && existsSync(nodeModulesDir)) {
    try {
      const stamp = JSON.parse(await readFile(stampPath, 'utf8'))
      if (sameDependencies(stamp?.dependencies, dependencies)) {
        return { dir: targetDir, nodeModulesDir, cached: true }
      }
    } catch {
      // Rebuild cache if stamp is corrupted.
    }
  }

  await mkdir(dirname(targetDir), { recursive: true })
  const stageDir = await mkdtemp(join(dirname(targetDir), `.stage-${cacheKey}-`))
  try {
    await writeFile(
      join(stageDir, 'package.json'),
      `${JSON.stringify({ name: `deps-${cacheKey}`, version: '1.0.0', private: true, dependencies }, null, 2)}\n`,
      'utf8',
    )
    const npmArgs = ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund']
    const registry = String(process.env.CAPABILITY_CENTER_NPM_REGISTRY ?? '').trim()
    if (registry) npmArgs.push('--registry', registry)
    const result = spawnSync('npm', npmArgs, {
      cwd: stageDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    if (result.status !== 0) {
      throw new Error(`安装 npm 运行依赖失败 (${cacheKey})：\n${result.stdout || ''}\n${result.stderr || ''}`)
    }
    const stagedModules = join(stageDir, 'node_modules')
    await stripInstallHooks(stagedModules)
    await writeFile(
      join(stageDir, '.deps-stamp.json'),
      `${JSON.stringify({ dependencies }, null, 2)}\n`,
      'utf8',
    )
    await rm(targetDir, { recursive: true, force: true })
    await cp(stageDir, targetDir, { recursive: true })
  } finally {
    await rm(stageDir, { recursive: true, force: true })
  }
  return { dir: targetDir, nodeModulesDir, cached: false }
}
