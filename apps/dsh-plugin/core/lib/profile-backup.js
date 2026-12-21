import { CapabilityError } from '../../../../packages/protocol/manifest.js'

export const PROFILE_BACKUP_SCHEMA_VERSION = 1
export const PROFILE_BACKUP_KIND = 'dsh-cc-profile-backup'
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u

export function exportProfileBackup(service) {
  const entries = service.ledger.list()
    .filter(entry => entry.preexisting !== true && entry.manifest?.hidden !== true)
    .sort((left, right) => left.id.localeCompare(right.id))

  return {
    schemaVersion: PROFILE_BACKUP_SCHEMA_VERSION,
    kind: PROFILE_BACKUP_KIND,
    exportedAt: new Date().toISOString(),
    coreVersion: service.version,
    serverUrl: service.catalogSync?.source || service.defaultCatalogUrl || null,
    capabilities: entries.map(entry => ({
      id: entry.id,
      name: entry.manifest?.name ?? entry.id,
      type: entry.type,
      version: entry.version,
      enabled: entry.enabled !== false,
      rootInstalled: entry.rootInstalled === true,
    })),
  }
}

export function validateProfileBackup(payload) {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw Object.assign(new CapabilityError('invalid-backup', '备份文件格式无效：必须为 JSON 对象。'), { status: 400 })
  }
  if (payload.schemaVersion !== PROFILE_BACKUP_SCHEMA_VERSION || payload.kind !== PROFILE_BACKUP_KIND) {
    throw Object.assign(
      new CapabilityError('invalid-backup', '不支持的备份文件版本或类型，请使用能力中心导出的清单文件。'),
      { status: 400 },
    )
  }
  if (!Array.isArray(payload.capabilities) || payload.capabilities.length > 200) {
    throw Object.assign(
      new CapabilityError('invalid-backup', '备份文件中的能力列表无效或超过 200 项上限。'),
      { status: 400 },
    )
  }
  const seen = new Set()
  const items = []
  for (const raw of payload.capabilities) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw Object.assign(new CapabilityError('invalid-backup', '备份文件包含格式错误的能力条目。'), { status: 400 })
    }
    if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) {
      throw Object.assign(new CapabilityError('invalid-backup', `备份文件包含无效的能力 ID：${String(raw.id)}`), { status: 400 })
    }
    if (seen.has(raw.id)) continue
    seen.add(raw.id)
    items.push({
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : raw.id,
      type: typeof raw.type === 'string' ? raw.type : undefined,
      version: typeof raw.version === 'string' ? raw.version : undefined,
      enabled: raw.enabled !== false,
      rootInstalled: raw.rootInstalled === true,
    })
  }
  return {
    serverUrl: typeof payload.serverUrl === 'string' && payload.serverUrl.trim() ? payload.serverUrl.trim() : null,
    capabilities: items,
  }
}

export async function restoreProfileBackup(service, payload, { serverUrl, dryRun = false, force = false } = {}) {
  if (service.recoveryRequired) {
    throw Object.assign(
      new CapabilityError('recovery-required', '存在未完成的恢复锁定，请先解除锁定后再导入恢复。'),
      { status: 409 },
    )
  }
  const backup = validateProfileBackup(payload)
  const effectiveServer = String(serverUrl ?? '').trim()
    || service.catalogSync?.source
    || service.defaultCatalogUrl
    || backup.serverUrl
    || ''

  let online
  if (effectiveServer !== '') {
    try {
      online = await service.catalog(effectiveServer, { force: false })
    } catch {
      online = (await service.catalogSync.snapshot(effectiveServer)).catalog
    }
  }
  const onlineById = new Map((online?.items ?? []).map(item => [item.id, item]))

  // Prefer root-installed capabilities first so composites install their children cleanly.
  const ordered = [...backup.capabilities].sort((a, b) => Number(b.rootInstalled) - Number(a.rootInstalled))
  const plan = {
    toInstall: [],
    toToggle: [],
    alreadyMatched: [],
    unavailable: [],
  }

  for (const item of ordered) {
    const existing = service.ledger.get(item.id)
    if (existing === undefined) {
      if (!onlineById.has(item.id)) {
        plan.unavailable.push({ id: item.id, name: item.name, reason: '当前目录中不存在该能力' })
      } else {
        plan.toInstall.push(item)
        if (!item.enabled) plan.toToggle.push({ ...item, targetEnabled: false })
      }
      continue
    }
    const currentEnabled = existing.enabled !== false
    if (currentEnabled !== item.enabled) {
      plan.toToggle.push({ ...item, targetEnabled: item.enabled })
    } else {
      plan.alreadyMatched.push({ id: item.id, name: item.name, version: existing.version })
    }
  }

  if (dryRun) {
    return {
      dryRun: true,
      serverUrl: effectiveServer || null,
      ...plan,
    }
  }

  if (plan.toInstall.length > 0 || plan.toToggle.length > 0) {
    service.assertNoRunningAgents?.({ force, actionLabel: '导入恢复能力清单' })
  }

  const installed = []
  const toggled = []
  const failed = []
  let restartRequired = false

  for (const item of plan.toInstall) {
    if (service.ledger.get(item.id) !== undefined) continue
    try {
      const started = service.startAction(effectiveServer, item.id, 'install', { force })
      const finalOp = await service.waitForOperation(started.id)
      if (finalOp.status === 'failed') {
        failed.push({ id: item.id, name: item.name, action: 'install', error: finalOp.error || '安装失败' })
      } else {
        installed.push({ id: item.id, name: item.name, status: finalOp.status })
        if (finalOp.status === 'restart-required' || finalOp.activation === 'restart-required') {
          restartRequired = true
          break
        }
      }
    } catch (error) {
      failed.push({ id: item.id, name: item.name, action: 'install', error: error instanceof Error ? error.message : String(error) })
    }
  }

  if (!restartRequired) {
    for (const item of plan.toToggle) {
      const existing = service.ledger.get(item.id)
      if (existing === undefined) continue
      if ((existing.enabled !== false) === item.targetEnabled) continue
      const action = item.targetEnabled ? 'enable' : 'disable'
      try {
        const started = service.startAction(effectiveServer, item.id, action, { force })
        const finalOp = await service.waitForOperation(started.id)
        if (finalOp.status === 'failed') {
          failed.push({ id: item.id, name: item.name, action, error: finalOp.error || '启停失败' })
        } else {
          toggled.push({ id: item.id, name: item.name, enabled: item.targetEnabled })
          if (finalOp.status === 'restart-required' || finalOp.activation === 'restart-required') {
            restartRequired = true
            break
          }
        }
      } catch (error) {
        failed.push({ id: item.id, name: item.name, action, error: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  return {
    dryRun: false,
    installed,
    toggled,
    alreadyMatched: plan.alreadyMatched,
    unavailable: plan.unavailable,
    failed,
    restartRequired,
  }
}
