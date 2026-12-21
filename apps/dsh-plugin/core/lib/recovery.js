import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CapabilityError } from '../../../../packages/protocol/manifest.js'
import {
  rollbackLegacyPythonUninstall,
  rollbackPython,
  rollbackPythonToggle,
  rollbackPythonUninstall,
  rollbackSkill,
  rollbackSkillUninstall,
} from './installers.js'
import { removeRuntime } from './runtime.js'

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function installedBundle(service, packageName) {
  const manager = service.pluginManager()
  if (typeof manager?.listBundles !== 'function') {
    throw new CapabilityError('recovery-unverifiable', 'DSH 未提供 listBundles，无法确认插件恢复结果。')
  }
  const bundles = await manager.listBundles()
  return bundles.find(bundle => bundle.name === packageName)
}

export async function removePluginForRecovery(service, packageName) {
  const manager = service.pluginManager()
  const current = await installedBundle(service, packageName)
  if (current?.installed !== true) return
  const result = await manager.removeBundle(packageName)
  if (!['applied', 'restart-required'].includes(result?.application)) {
    throw new CapabilityError(
      'recovery-remove-failed',
      `恢复时移除插件 ${packageName} 未得到可信结果：${result?.error?.diagnostic ?? result?.application ?? '无结果'}`,
    )
  }
  const after = await installedBundle(service, packageName)
  if (after?.installed === true || after?.enabled === true) {
    throw new CapabilityError('recovery-remove-unverified', `插件 ${packageName} 移除后仍被 profile 记录。`)
  }
}

export async function recoverIntent(service, intent) {
  if (intent.kind === 'runtime-create') {
    await removeRuntime(service.dataRoot, intent)
    return
  }
  if (intent.kind === 'skill') {
    await rollbackSkill(intent)
    return
  }
  if (intent.kind === 'python') {
    await rollbackPython(intent)
    return
  }
  if (intent.kind === 'skill-uninstall') {
    await rollbackSkillUninstall(intent)
    return
  }
  if (intent.kind === 'python-uninstall') {
    await rollbackPythonUninstall(intent)
    return
  }
  if (intent.kind === 'python-disable' || intent.kind === 'python-enable') {
    await rollbackPythonToggle(intent)
    return
  }
  if (intent.kind === 'legacy-python-uninstall') {
    await rollbackLegacyPythonUninstall(intent)
    return
  }
  if (intent.kind === 'plugin-install') {
    await removePluginForRecovery(service, intent.packageName)
    return
  }
  if (intent.kind === 'plugin-remove') {
    if (typeof intent.beforeArchive !== 'string' || intent.beforeArchive === '') {
      throw new CapabilityError(
        'recovery-artifact-missing',
        `插件 ${intent.packageName} 缺少旧版缓存，无法证明恢复到 ${intent.beforeVersion ?? '原版本'}。`,
      )
    }
    const manager = service.pluginManager()
    const current = await installedBundle(service, intent.packageName)
    if (current?.installed === true && current.version === intent.beforeVersion) return
    if (current?.installed === true) await removePluginForRecovery(service, intent.packageName)
    const restored = await manager.installBundle(
      intent.beforeArchive,
      service.pluginInstallOptions(intent.beforeEnabled !== false),
    )
    if (!['applied', 'restart-required', 'overridden'].includes(restored?.application)) {
      throw new CapabilityError(
        'recovery-install-failed',
        `恢复插件 ${intent.packageName} 失败：${restored?.error?.diagnostic ?? restored?.application ?? '无结果'}`,
      )
    }
    const after = await installedBundle(service, intent.packageName)
    if (after?.installed !== true || (intent.beforeVersion !== undefined && after.version !== intent.beforeVersion)) {
      throw new CapabilityError(
        'recovery-install-unverified',
        `插件 ${intent.packageName} 恢复后版本与账本不一致。`,
      )
    }
    return
  }
  if (intent.kind === 'plugin-toggle') {
    const manager = service.pluginManager()
    if (typeof manager?.setBundleEnabled !== 'function') {
      throw new CapabilityError('recovery-unverifiable', 'DSH 未提供 setBundleEnabled，无法恢复插件启停状态。')
    }
    const result = await manager.setBundleEnabled(intent.packageName, intent.beforeEnabled === true)
    if (!['applied', 'restart-required'].includes(result?.application)) {
      throw new CapabilityError(
        'recovery-toggle-failed',
        `恢复插件 ${intent.packageName} 启停状态失败：${result?.error?.diagnostic ?? result?.application ?? '无结果'}`,
      )
    }
    const after = await installedBundle(service, intent.packageName)
    if (after?.installed === true && after.enabled !== (intent.beforeEnabled === true)) {
      throw new CapabilityError('recovery-toggle-unverified', `插件 ${intent.packageName} 恢复后启停状态不一致。`)
    }
    return
  }
  throw new CapabilityError('recovery-intent-unknown', `未知恢复意图：${intent.kind}`)
}

export async function rollbackJournalIntents(service, journal) {
  const errors = []
  for (const intent of [...(journal.intents ?? [])].reverse()) {
    try {
      await recoverIntent(service, intent)
    } catch (error) {
      errors.push(`${intent.itemId ?? intent.packageName ?? intent.kind}: ${messageOf(error)}`)
    }
  }
  if (errors.length > 0) {
    throw Object.assign(new CapabilityError('rollback-incomplete', errors.join('；')), {
      rollbackErrors: errors,
    })
  }
}

export async function recoverInterruptedJournals(service) {
  const journals = await service.ledger.pending()
  const unresolved = journals.filter(journal =>
    journal.phase === 'unreadable' || journal.recoveryRequired === true)
  if (unresolved.length > 0) {
    service.recoveryRequired = true
    for (const journal of unresolved) {
      service.recoveryMessages.push(
        `${journal.operationId}: 操作日志无法解析或此前恢复未完成；已保留现场并停止自动修改`,
      )
    }
    return
  }
  for (const journal of journals) {
    if (journal.phase === 'ledger-committed' || journal.phase === 'committed') {
      await service.ledger.close(journal.operationId)
      continue
    }
    try {
      const rollback = journal.rollback ?? {}
      const intents = Array.isArray(journal.intents) ? journal.intents : []
      for (const intent of [...intents].reverse()) {
        await recoverIntent(service, intent)
      }
      if (rollback.skill !== undefined) await rollbackSkill(rollback.skill)
      if (rollback.python !== undefined) await rollbackPython(rollback.python)
      if (journal.beforeLedger !== undefined) {
        service.ledger.restore(journal.beforeLedger)
        await service.ledger.write()
      }
      await service.ledger.close(journal.operationId)
    } catch (error) {
      service.recoveryRequired = true
      service.recoveryMessages.push(`${journal.operationId}: ${messageOf(error)}`)
      await service.ledger.updateJournal(journal.operationId, {
        phase: 'recovery-required',
        recoveryRequired: true,
        recoveryError: messageOf(error),
      }).catch(() => undefined)
    }
  }
}

export async function resolveRecoveryLock(service) {
  if (service.disposed || !service.acceptingWork) {
    throw new CapabilityError('disposed', '能力中心核心正在关闭或切换。')
  }
  await service.drain()
  const archiveDir = join(service.dataRoot, 'operations-archived')
  await mkdir(archiveDir, { recursive: true })
  let names = []
  try {
    names = await readdir(service.ledger.journalRoot)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  let archivedCount = 0
  const stamp = Date.now()
  for (const name of names.filter(candidate => candidate.endsWith('.json'))) {
    const from = join(service.ledger.journalRoot, name)
    const to = join(archiveDir, `${stamp}-${name}`)
    await rename(from, to).catch(() => rm(from, { force: true }))
    archivedCount += 1
  }
  service.recoveryRequired = false
  service.recoveryMessages = []
  await service.ledger.open()
  await service.migrateLegacy()
  await service.reconcilePluginEnabledStates().catch(() => undefined)
  await service.syncAllSkills()
  await service.refreshRestartRequired()
  return { resolved: true, archivedCount, recoveryRequired: service.recoveryRequired }
}
