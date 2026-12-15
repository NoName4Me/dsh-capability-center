import { lstat, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { CapabilityError } from './manifest.js'
import { pruneOldUsageFiles } from './telemetry.js'

async function dirStats(target) {
  let bytes = 0
  let files = 0
  async function walk(current) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        try {
          const info = await lstat(full)
          bytes += info.size
          files += 1
        } catch {
          // File may have been moved concurrently.
        }
      }
    }
  }
  await walk(target)
  // 5. Prune telemetry usage history older than 180 days
  const prunedUsage = await pruneOldUsageFiles(dataRoot, 180).catch(() => [])
  for (const label of prunedUsage) removedPaths.push(label)

  return { bytes, files }
}

export async function inspectStorageUsage(dataRoot) {
  const buckets = ['artifacts', 'releases', 'runtimes', 'rollback', 'removed', 'operations-archived', 'data']
  const breakdown = {}
  let totalBytes = 0
  let totalFiles = 0
  for (const name of buckets) {
    const stats = await dirStats(join(dataRoot, name))
    breakdown[name] = stats
    totalBytes += stats.bytes
    totalFiles += stats.files
  }
  // 5. Prune telemetry usage history older than 180 days
  const prunedUsage = await pruneOldUsageFiles(dataRoot, 180).catch(() => [])
  for (const label of prunedUsage) removedPaths.push(label)

  return {
    dataRoot,
    totalBytes,
    totalFiles,
    breakdown,
    measuredAt: new Date().toISOString(),
  }
}

async function listSubdirs(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => entry.name)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

async function removeIfEmpty(dir) {
  try {
    const remaining = await readdir(dir)
    if (remaining.length === 0) await rm(dir, { recursive: true, force: true })
  } catch {
    // Ignore missing directory.
  }
}

export async function collectGarbage({
  dataRoot,
  ledger,
  engineState,
  recoveryRequired = false,
  hasPendingActions = false,
}) {
  if (recoveryRequired) {
    throw new CapabilityError('gc-blocked', '存在待恢复的异常操作，已暂停缓存清理以保护现场。')
  }
  if (hasPendingActions) {
    throw new CapabilityError('gc-blocked', '当前有能力操作正在执行，请等待完成后再清理缓存。')
  }

  const protectedArtifactDirs = new Set()
  const protectedRuntimeDirs = new Set()
  for (const entry of ledger.list()) {
    protectedArtifactDirs.add(resolve(dataRoot, 'artifacts', entry.id, entry.version))
    for (const artifactPath of entry.artifacts ?? []) {
      if (typeof artifactPath === 'string' && artifactPath.length > 0) {
        protectedArtifactDirs.add(resolve(artifactPath, '..'))
      }
    }
    if (typeof entry.auxRuntime?.directory === 'string') {
      protectedRuntimeDirs.add(resolve(entry.auxRuntime.directory))
    }
    if (typeof entry.runtimeRoot === 'string') {
      protectedRuntimeDirs.add(resolve(entry.runtimeRoot))
    }
    protectedRuntimeDirs.add(resolve(dataRoot, 'runtimes', entry.id, entry.version))
  }

  const protectedReleases = new Set([
    engineState?.current?.version,
    engineState?.previous?.version,
    engineState?.pending?.version,
  ].filter(v => typeof v === 'string' && v.length > 0))

  const removedPaths = []
  let reclaimedBytes = 0

  async function purge(target, label) {
    const stats = await dirStats(target)
    await rm(target, { recursive: true, force: true })
    reclaimedBytes += stats.bytes
    removedPaths.push(label)
  }

  // 1. Prune stale artifact caches not referenced by active ledger entries
  const artifactsRoot = join(dataRoot, 'artifacts')
  for (const id of await listSubdirs(artifactsRoot)) {
    const idDir = join(artifactsRoot, id)
    for (const ver of await listSubdirs(idDir)) {
      const verDir = resolve(idDir, ver)
      if (!protectedArtifactDirs.has(verDir)) {
        await purge(verDir, `artifacts/${id}/${ver}`)
      }
    }
    await removeIfEmpty(idDir)
  }

  // 2. Prune orphan runtimes not referenced by active ledger entries
  const runtimesRoot = join(dataRoot, 'runtimes')
  for (const id of await listSubdirs(runtimesRoot)) {
    const idDir = join(runtimesRoot, id)
    for (const ver of await listSubdirs(idDir)) {
      const verDir = resolve(idDir, ver)
      if (!protectedRuntimeDirs.has(verDir)) {
        await purge(verDir, `runtimes/${id}/${ver}`)
      }
    }
    await removeIfEmpty(idDir)
  }

  // 3. Prune obsolete core releases (strictly keeping current, previous, pending)
  const releasesRoot = join(dataRoot, 'releases')
  for (const name of await listSubdirs(releasesRoot)) {
    if (protectedReleases.has(name)) continue
    await purge(join(releasesRoot, name), `releases/${name}`)
  }

  // 4. Prune completed rollback / removed / archived journal directories
  for (const bucket of ['rollback', 'removed', 'operations-archived']) {
    const bucketRoot = join(dataRoot, bucket)
    let entries = []
    try {
      entries = await readdir(bucketRoot, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(bucketRoot, entry.name)
      if (entry.isDirectory()) {
        await purge(full, `${bucket}/${entry.name}`)
      } else if (entry.isFile()) {
        const info = await lstat(full).catch(() => null)
        await rm(full, { force: true })
        reclaimedBytes += info?.size ?? 0
        removedPaths.push(`${bucket}/${entry.name}`)
      }
    }
  }

  // 5. Prune telemetry usage history older than 180 days
  const prunedUsage = await pruneOldUsageFiles(dataRoot, 180).catch(() => [])
  for (const label of prunedUsage) removedPaths.push(label)

  return {
    reclaimedBytes,
    removedCount: removedPaths.length,
    removedPaths,
    storage: await inspectStorageUsage(dataRoot),
  }
}
