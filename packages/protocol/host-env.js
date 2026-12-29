import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseVersion } from './semver.js'

export const DEFAULT_TARGET_DSH = '0.2.1-rc.2'

const DSH_HOST_PACKAGES = new Set([
  '@deepseek-ai/dsh',
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-desktop',
  '@deepseek-ai/dsh-desktop-host',
])

function validSemver(value) {
  return typeof value === 'string' && parseVersion(value.trim()) !== null ? value.trim() : null
}

function safeReadCtx(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return undefined
  try {
    if (typeof ctx.get === 'function') return ctx.get(key)
    return ctx[key]
  } catch {
    return undefined
  }
}

function readDshPackageVersion(pkgPath) {
  if (typeof pkgPath !== 'string' || pkgPath.trim() === '') return null
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    if (pkg && typeof pkg === 'object' && DSH_HOST_PACKAGES.has(pkg.name)) {
      return validSemver(pkg.version)
    }
  } catch {
    return null
  }
  return null
}

function detectFromInstallAnchor(anchor) {
  if (typeof anchor !== 'string' || anchor.trim() === '') return null
  const normalized = anchor.trim()
  const candidates = basename(normalized).toLowerCase() === 'package.json'
    ? [normalized, join(dirname(normalized), '..', 'dsh-app-boot', 'package.json')]
    : [
        join(normalized, 'package.json'),
        join(normalized, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
        join(normalized, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'),
      ]
  for (const candidate of candidates) {
    const version = readDshPackageVersion(candidate)
    if (version) return version
  }
  return null
}

function detectFromArgv(argv) {
  if (!Array.isArray(argv)) return null
  for (const raw of argv.slice(1, 6)) {
    if (typeof raw !== 'string') continue
    const arg = raw.trim()
    if (arg === '' || arg.startsWith('-')) continue

    for (const candidate of [
      join(arg, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
      join(arg, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'),
    ]) {
      const version = readDshPackageVersion(candidate)
      if (version) return version
    }

    let resolved = arg
    try {
      resolved = realpathSync(arg)
    } catch {
      resolved = resolve(arg)
    }
    let current = resolved
    for (let depth = 0; depth <= 4; depth += 1) {
      const version = readDshPackageVersion(join(current, 'package.json'))
      if (version) return version
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return null
}

export function detectHostDshVersion(ctx = undefined, runtimeVersion = undefined, options = undefined) {
  const env = options?.env ?? process.env
  const argv = options?.argv ?? process.argv

  const fromRuntime = validSemver(runtimeVersion)
  if (fromRuntime) return { version: fromRuntime, source: 'runtime', detected: true }

  const fromEnv = validSemver(env?.DSH_HOST_VERSION)
  if (fromEnv) return { version: fromEnv, source: 'env', detected: true }

  const fromCtx = validSemver(safeReadCtx(ctx, 'app')?.version)
    ?? validSemver(safeReadCtx(ctx, 'dshVersion'))
    ?? validSemver(safeReadCtx(ctx, 'version'))
  if (fromCtx) return { version: fromCtx, source: 'host-ctx', detected: true }

  const fromAnchor = detectFromInstallAnchor(safeReadCtx(ctx, 'profileContext')?.installAnchor)
    ?? detectFromInstallAnchor(safeReadCtx(ctx, 'pluginManager')?.profile?.installAnchor)
  if (fromAnchor) return { version: fromAnchor, source: 'profile-install-anchor', detected: true }

  const pkgName = String(env?.npm_package_name ?? '').toLowerCase()
  if (pkgName.includes('dsh') || pkgName.includes('deepseek-harness')) {
    const fromNpm = validSemver(env?.npm_package_version)
    if (fromNpm) return { version: fromNpm, source: 'npm-env', detected: true }
  }

  const fromArgv = detectFromArgv(argv)
  if (fromArgv) return { version: fromArgv, source: 'process-argv', detected: true }

  return { version: DEFAULT_TARGET_DSH, source: 'fallback', detected: false }
}
