import { arch, platform, release } from 'node:os'
import { join } from 'node:path'
import { readJson } from './atomic.js'
import { inspectStorageUsage } from './storage-gc.js'

export async function buildDiagnosticsReport(service) {
  const engineState = await readJson(join(service.dataRoot, 'engine-state.json'), null)
  const storage = await inspectStorageUsage(service.dataRoot)
  const snapshot = await service.catalogSync.snapshot(service.catalogSync.source).catch(() => ({}))

  const ledgerSummary = service.ledger.list().map(entry => ({
    id: entry.id,
    type: entry.type,
    version: entry.version,
    enabled: entry.enabled !== false,
    source: entry.source ?? null,
    healthStatus: entry.latestHealth?.status ?? 'unknown',
    healthDetail: entry.latestHealth?.detail ?? null,
    dependencyOwners: entry.dependencyOwners ?? [],
    legacy: entry.legacy === true,
    preexisting: entry.preexisting === true,
  }))

  const recentOperations = [...service.operations.values()]
    .slice(-15)
    .reverse()
    .map(op => ({
      id: op.id,
      action: op.action,
      itemId: op.itemId,
      status: op.status,
      phase: op.phase,
      error: op.error ?? null,
      updatedAt: op.updatedAt,
      tailLogs: (op.logs ?? []).slice(-5),
    }))

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    terminalId: service.telemetry?.terminalId ?? null,
    platform: {
      os: platform(),
      arch: arch(),
      release: release(),
      node: process.version,
    },
    host: {
      dshVersion: service.hostEnv?.version ?? '0.2.1-rc.2',
      source: service.hostEnv?.source ?? 'fallback',
      detected: service.hostEnv?.detected === true,
    },
    core: {
      activeVersion: service.version,
      recoveryRequired: service.recoveryRequired,
      recoveryMessages: service.recoveryMessages,
      legacyManagerEnabled: service.legacyManagerEnabled,
      engineState: engineState
        ? {
            current: engineState.current?.version ?? null,
            previous: engineState.previous?.version ?? null,
            pending: engineState.pending?.version ?? null,
            lastFailure: engineState.lastFailure ?? null,
            updatedAt: engineState.updatedAt ?? null,
          }
        : null,
    },
    catalog: {
      source: service.catalogSync.source || null,
      cachedRevision: snapshot?.catalog?.revision ?? null,
      cachedItemCount: snapshot?.catalog?.items?.length ?? 0,
      stale: snapshot?.stale === true,
      lastSyncedAt: snapshot?.lastSyncedAt ?? null,
    },
    storage: {
      totalBytes: storage.totalBytes,
      totalFiles: storage.totalFiles,
      breakdown: storage.breakdown,
    },
    ledger: ledgerSummary,
    recentOperations,
  }
}
