import { parseVersion } from './semver.js'

export const DEFAULT_TARGET_DSH = '0.2.1-rc.2'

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

export function detectHostDshVersion(ctx = undefined, runtimeVersion = undefined) {
  const fromRuntime = validSemver(runtimeVersion)
  if (fromRuntime) return { version: fromRuntime, source: 'runtime', detected: true }

  const fromEnv = validSemver(process.env.DSH_HOST_VERSION)
  if (fromEnv) return { version: fromEnv, source: 'env', detected: true }

  const fromCtx = validSemver(safeReadCtx(ctx, 'app')?.version)
    ?? validSemver(safeReadCtx(ctx, 'dshVersion'))
    ?? validSemver(safeReadCtx(ctx, 'version'))
  if (fromCtx) return { version: fromCtx, source: 'host-ctx', detected: true }

  const pkgName = String(process.env.npm_package_name ?? '').toLowerCase()
  if (pkgName.includes('dsh') || pkgName.includes('deepseek-harness')) {
    const fromNpm = validSemver(process.env.npm_package_version)
    if (fromNpm) return { version: fromNpm, source: 'npm-env', detected: true }
  }

  return { version: DEFAULT_TARGET_DSH, source: 'fallback', detected: false }
}
