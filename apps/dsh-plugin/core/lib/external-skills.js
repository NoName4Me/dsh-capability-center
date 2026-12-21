import { randomUUID } from 'node:crypto'
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { ArchiveError, readZip } from '../../../../packages/protocol/archive.js'
import { CapabilityError } from '../../../../packages/protocol/manifest.js'

const MAX_SKILL_MD_BYTES = 512 * 1024
const MAX_SCAN_DEPTH = 6
const MAX_SCAN_FILES = 2_000
export const MAX_IMPORT_ZIP_BYTES = 20 * 1024 * 1024
const MAX_IMPORT_UNPACKED_BYTES = 64 * 1024 * 1024
const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024
const MAX_IMPORT_FILES = 1_000
const SAFE_DIR_NAME = /^[^/\\\0]+$/u

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function unquoteYaml(value) {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function parseSkillFrontmatter(raw) {
  const text = String(raw ?? '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)
  if (match === null) {
    return {
      name: '',
      description: '',
      body: text.trim(),
      hasFrontmatter: false,
    }
  }
  const header = match[1]
  const nameMatch = /^name:\s*([^\r\n]+)$/mu.exec(header)
  const descMatch = /^description:\s*([^\r\n]+)$/mu.exec(header)
  return {
    name: nameMatch ? unquoteYaml(nameMatch[1]) : '',
    description: descMatch ? unquoteYaml(descMatch[1]) : '',
    body: text.slice(match[0].length).trim(),
    hasFrontmatter: true,
  }
}

async function moveDirectory(source, target) {
  try {
    await rename(source, target)
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    await cp(source, target, { recursive: true, errorOnExist: true, force: false })
    await rm(source, { recursive: true, force: true })
  }
}

async function measureDirectory(root) {
  let bytes = 0
  let fileCount = 0
  let truncated = false

  async function walk(directory, depth) {
    if (depth > MAX_SCAN_DEPTH || fileCount >= MAX_SCAN_FILES) {
      truncated = true
      return
    }
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (fileCount >= MAX_SCAN_FILES) {
        truncated = true
        return
      }
      if (entry.isSymbolicLink()) continue
      const fullPath = join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1)
      } else if (entry.isFile()) {
        fileCount += 1
        try {
          const info = await lstat(fullPath)
          bytes += info.size
        } catch {
          // Ignore unreadable entry.
        }
      }
    }
  }

  await walk(root, 0)
  return { bytes, fileCount, truncated }
}

function isSafeDirName(name) {
  return typeof name === 'string'
    && name.length > 0
    && name.length <= 128
    && name !== '.'
    && name !== '..'
    && !name.startsWith('.')
    && SAFE_DIR_NAME.test(name)
}

async function scanSkillRoot(root, { enabled, managedSkillIds }) {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const results = []
  for (const entry of entries) {
    const dirName = entry.name
    if (!isSafeDirName(dirName)) continue
    if (enabled && managedSkillIds.has(dirName)) continue
    const dirPath = join(root, dirName)
    let info
    try {
      info = await lstat(dirPath)
    } catch {
      continue
    }
    const isSymlink = info.isSymbolicLink()
    if (!isSymlink && !info.isDirectory()) continue

    const skillMdPath = join(dirPath, 'SKILL.md')
    let raw = null
    let hasSkillMd = false
    try {
      const mdInfo = await lstat(skillMdPath)
      if (mdInfo.isFile() && mdInfo.size <= MAX_SKILL_MD_BYTES) {
        raw = await readFile(skillMdPath, 'utf8')
        hasSkillMd = true
      } else if (mdInfo.isFile()) {
        hasSkillMd = true
      }
    } catch {
      // Directory may not contain SKILL.md yet; still surface if disabled or skip?
      // Only surface directories that contain SKILL.md so unrelated folders aren't shown as skills.
      continue
    }

    const parsed = raw !== null
      ? parseSkillFrontmatter(raw)
      : { name: '', description: '', body: '', hasFrontmatter: false }
    const stats = isSymlink ? { bytes: 0, fileCount: 0, truncated: false } : await measureDirectory(dirPath)
    const id = enabled ? `manual:${dirName}` : `manual-disabled:${dirName}`
    results.push({
      id,
      dirName,
      name: parsed.name || dirName,
      description: parsed.description || (hasSkillMd ? '未在 SKILL.md 中声明描述。' : '缺少 SKILL.md。'),
      source: 'manual',
      sourceLabel: isSymlink ? '本机符号链接' : '本机手动',
      provider: 'manual',
      enabled,
      manageable: !isSymlink,
      readonlyReason: isSymlink ? '符号链接技能不支持在此停用或删除，请在文件系统手动管理。' : undefined,
      isSymlink,
      path: dirPath,
      skillMdPath,
      bytes: stats.bytes,
      fileCount: stats.fileCount,
      updatedAt: info.mtime?.toISOString?.() ?? null,
    })
  }
  return results
}

function classifyRuntimeSource(skill) {
  const source = String(skill?.source ?? '').toLowerCase()
  const provider = String(skill?.provider ?? '').trim()
  if (source === 'builtin' || provider === 'builtin') {
    return { source: 'builtin', sourceLabel: '内置技能' }
  }
  if (source === 'workspace' || source === 'project') {
    return { source: 'workspace', sourceLabel: '工作区技能' }
  }
  return {
    source: 'plugin',
    sourceLabel: provider ? `插件 (${provider})` : '插件/外部提供',
  }
}

function extractInlineSkillContent(skill) {
  if (!skill || typeof skill !== 'object') return undefined
  for (const key of ['content', 'body', 'instructions', 'markdown', 'text']) {
    if (typeof skill[key] === 'string' && skill[key].trim() !== '') {
      return skill[key]
    }
  }
  return undefined
}

function extractSkillPaths(skill) {
  if (!skill || typeof skill !== 'object') return { skillMdPath: '', dirPath: '' }
  const rawPath = [skill.path, skill.filePath, skill.skillPath]
    .find(value => typeof value === 'string' && value.trim() !== '') ?? ''
  const resourceDir = skill.resourceBase?.kind === 'directory'
    && typeof skill.resourceBase?.path === 'string'
    && skill.resourceBase.path.trim() !== ''
    ? skill.resourceBase.path.trim()
    : ''
  if (rawPath) {
    const isMd = /[/\\]SKILL\.md$/iu.test(rawPath) || rawPath === 'SKILL.md'
    return {
      skillMdPath: isMd ? rawPath : join(rawPath, 'SKILL.md'),
      dirPath: isMd ? dirname(rawPath) : rawPath,
    }
  }
  if (resourceDir) {
    return {
      skillMdPath: join(resourceDir, 'SKILL.md'),
      dirPath: resourceDir,
    }
  }
  return { skillMdPath: '', dirPath: '' }
}

async function readSkillFileIfPresent(candidatePath) {
  if (!candidatePath) return ''
  const tryFile = async filePath => {
    const info = await stat(filePath)
    if (!info.isFile()) return ''
    if (info.size > MAX_SKILL_MD_BYTES) {
      throw Object.assign(
        new CapabilityError('skill-too-large', 'SKILL.md 体积超过 512 KiB，暂不支持在线预览。'),
        { status: 413 },
      )
    }
    return await readFile(filePath, 'utf8')
  }
  try {
    const info = await stat(candidatePath)
    if (info.isFile()) return await tryFile(candidatePath)
    if (info.isDirectory()) return await tryFile(join(candidatePath, 'SKILL.md'))
  } catch (error) {
    if (error instanceof CapabilityError) throw error
  }
  return ''
}

async function scanRuntimeSkills(service, knownPaths, managedSkillIds) {
  const registry = service.skillRegistry?.()
  if (typeof registry?.list !== 'function') return []
  let listed
  try {
    listed = await registry.list()
  } catch {
    return []
  }
  const items = Array.isArray(listed) ? listed : Array.isArray(listed?.items) ? listed.items : []
  const skillsRoot = resolve(join(service.home, 'skills')) + sep
  const results = []
  const seenIds = new Set()

  for (const skill of items) {
    if (!skill || typeof skill !== 'object') continue
    const name = typeof skill.name === 'string' ? skill.name.trim() : ''
    if (!name) continue
    if (skill.provider === 'dsh-cc' || managedSkillIds.has(name)) continue

    const { skillMdPath, dirPath } = extractSkillPaths(skill)
    const resolvedPath = skillMdPath ? resolve(skillMdPath) : ''
    if (resolvedPath && (knownPaths.has(resolvedPath) || resolvedPath.startsWith(skillsRoot))) {
      continue
    }

    const { source, sourceLabel } = classifyRuntimeSource(skill)
    const provider = typeof skill.provider === 'string' && skill.provider.trim() !== ''
      ? skill.provider.trim()
      : source
    const id = `runtime:${provider}:${name}`
    if (seenIds.has(id)) continue
    seenIds.add(id)

    const enabled = skill.invocation?.modelInvocable !== false && skill.invocation?.userInvocable !== false
    results.push({
      id,
      dirName: name,
      name,
      description: typeof skill.description === 'string' && skill.description.trim() !== ''
        ? skill.description.trim()
        : '未声明描述。',
      source,
      sourceLabel,
      provider,
      enabled,
      manageable: false,
      readonlyReason: source === 'workspace'
        ? '工作区技能请在对应项目目录中维护。'
        : source === 'builtin'
          ? 'DSH 内置技能为只读项。'
          : '该技能由其他插件或宿主提供，请在对应插件中管理。',
      isSymlink: false,
      path: dirPath,
      skillMdPath,
      bytes: 0,
      fileCount: 0,
      updatedAt: null,
      _inlineContent: extractInlineSkillContent(skill),
    })
  }
  return results
}

function publicExternalSkill(skill) {
  const { _inlineContent, ...rest } = skill
  return rest
}

export async function listExternalSkills(service) {
  const managedSkillIds = new Set(
    service.ledger.list()
      .filter(entry => entry.type === 'skill')
      .map(entry => entry.id),
  )
  const activeRoot = join(service.home, 'skills')
  const disabledRoot = join(service.home, 'skills-disabled')
  const [activeManual, disabledManual] = await Promise.all([
    scanSkillRoot(activeRoot, { enabled: true, managedSkillIds }),
    scanSkillRoot(disabledRoot, { enabled: false, managedSkillIds }),
  ])
  const knownPaths = new Set(
    [...activeManual, ...disabledManual]
      .map(item => item.skillMdPath ? resolve(item.skillMdPath) : '')
      .filter(Boolean),
  )
  const runtimeSkills = await scanRuntimeSkills(service, knownPaths, managedSkillIds)
  const all = [...activeManual, ...disabledManual, ...runtimeSkills]
  all.sort((left, right) => {
    if (left.source !== right.source) {
      const order = { manual: 0, plugin: 1, workspace: 2, builtin: 3 }
      return (order[left.source] ?? 9) - (order[right.source] ?? 9)
    }
    if (left.enabled !== right.enabled) return left.enabled ? -1 : 1
    return left.name.localeCompare(right.name, 'zh-CN')
  })
  return all
}

export async function listPublicExternalSkills(service) {
  return (await listExternalSkills(service)).map(publicExternalSkill)
}

export async function readExternalSkill(service, id) {
  if (typeof id !== 'string' || id.trim() === '') {
    throw Object.assign(new CapabilityError('invalid-skill-id', '缺少技能标识。'), { status: 400 })
  }
  const all = await listExternalSkills(service)
  const target = all.find(item => item.id === id)
  if (!target) {
    throw Object.assign(new CapabilityError('skill-not-found', '未找到该外部技能，可能已被移动或删除。'), { status: 404 })
  }
  let skillMdPath = target.skillMdPath
  let dirPath = target.path
  let content = await readSkillFileIfPresent(skillMdPath)

  if (!content && target.source !== 'manual') {
    const registry = service.skillRegistry?.()
    if (typeof registry?.get === 'function') {
      let definition
      try {
        definition = await registry.get(target.dirName, { signal: AbortSignal.timeout(3_000) })
      } catch {
        definition = undefined
      }
      if (definition && typeof definition === 'object') {
        const resolvedPaths = extractSkillPaths(definition)
        if (!skillMdPath && resolvedPaths.skillMdPath) skillMdPath = resolvedPaths.skillMdPath
        if (!dirPath && resolvedPaths.dirPath) dirPath = resolvedPaths.dirPath
        content = extractInlineSkillContent(definition) ?? ''
        if (!content && resolvedPaths.skillMdPath) {
          content = await readSkillFileIfPresent(resolvedPaths.skillMdPath)
        }
      }
    }
  }

  if (!content && typeof target._inlineContent === 'string') {
    content = target._inlineContent
  }
  return {
    ...publicExternalSkill(target),
    path: dirPath,
    skillMdPath,
    content,
  }
}

function assertStrictlyInside(parentDir, childPath) {
  const resolvedParent = resolve(parentDir)
  const resolvedChild = resolve(childPath)
  if (!resolvedChild.startsWith(resolvedParent + sep)) {
    throw Object.assign(new CapabilityError('unsafe-path', '目标路径超出技能目录边界。'), { status: 400 })
  }
  return resolvedChild
}

export async function setExternalSkillEnabled(service, id, enabled) {
  if (typeof id !== 'string' || id.trim() === '' || typeof enabled !== 'boolean') {
    throw Object.assign(new CapabilityError('invalid-request', '参数无效。'), { status: 400 })
  }
  const all = await listExternalSkills(service)
  const target = all.find(item => item.id === id)
  if (!target) {
    throw Object.assign(new CapabilityError('skill-not-found', '未找到该外部技能。'), { status: 404 })
  }
  if (target.source !== 'manual' || !target.manageable) {
    throw Object.assign(
      new CapabilityError('skill-readonly', target.readonlyReason || '该来源的技能不支持在此启停。'),
      { status: 400 },
    )
  }
  if (!isSafeDirName(target.dirName)) {
    throw Object.assign(new CapabilityError('unsafe-path', '技能目录名不合法。'), { status: 400 })
  }
  if (target.enabled === enabled) {
    return all.map(publicExternalSkill)
  }

  const activeRoot = join(service.home, 'skills')
  const disabledRoot = join(service.home, 'skills-disabled')
  const sourceRoot = target.enabled ? activeRoot : disabledRoot
  const destRoot = enabled ? activeRoot : disabledRoot
  const sourcePath = assertStrictlyInside(sourceRoot, join(sourceRoot, target.dirName))
  const destPath = assertStrictlyInside(destRoot, join(destRoot, target.dirName))

  const sourceInfo = await lstat(sourcePath).catch(() => null)
  if (!sourceInfo || sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) {
    throw Object.assign(new CapabilityError('unsafe-path', '源技能不是普通目录，已拒绝操作。'), { status: 400 })
  }
  const destExists = await lstat(destPath).then(() => true).catch(() => false)
  if (destExists) {
    throw Object.assign(
      new CapabilityError(
        'skill-target-exists',
        enabled
          ? `激活目录中已存在同名技能 ${target.dirName}，无法直接恢复。`
          : `停用目录中已存在同名技能 ${target.dirName}，无法直接停用。`,
      ),
      { status: 409 },
    )
  }

  await mkdir(destRoot, { recursive: true })
  try {
    await moveDirectory(sourcePath, destPath)
  } catch (error) {
    throw new CapabilityError('skill-toggle-failed', `${enabled ? '恢复' : '停用'}技能失败：${messageOf(error)}`)
  }
  return await listPublicExternalSkills(service)
}

export async function deleteExternalSkill(service, id, confirm) {
  if (confirm !== true) {
    throw Object.assign(new CapabilityError('confirm-required', '删除外部技能需要明确确认。'), { status: 400 })
  }
  if (typeof id !== 'string' || id.trim() === '') {
    throw Object.assign(new CapabilityError('invalid-request', '缺少技能标识。'), { status: 400 })
  }
  const all = await listExternalSkills(service)
  const target = all.find(item => item.id === id)
  if (!target) {
    throw Object.assign(new CapabilityError('skill-not-found', '未找到该外部技能。'), { status: 404 })
  }
  if (target.source !== 'manual' || !target.manageable) {
    throw Object.assign(
      new CapabilityError('skill-readonly', target.readonlyReason || '该来源的技能不支持在此删除。'),
      { status: 400 },
    )
  }
  if (!isSafeDirName(target.dirName)) {
    throw Object.assign(new CapabilityError('unsafe-path', '技能目录名不合法。'), { status: 400 })
  }

  const parentRoot = target.enabled ? join(service.home, 'skills') : join(service.home, 'skills-disabled')
  const targetPath = assertStrictlyInside(parentRoot, join(parentRoot, target.dirName))
  const info = await lstat(targetPath).catch(() => null)
  if (!info || info.isSymbolicLink() || !info.isDirectory()) {
    throw Object.assign(new CapabilityError('unsafe-path', '目标不是普通技能目录，已拒绝删除。'), { status: 400 })
  }
  await rm(targetPath, { recursive: true, force: false })
  return await listPublicExternalSkills(service)
}

function isArchiveJunkPath(path) {
  const parts = path.split('/')
  if (parts.some(part => part === '__MACOSX' || part === '.DS_Store' || part === 'Thumbs.db')) {
    return true
  }
  const leaf = parts[parts.length - 1] ?? ''
  return leaf.startsWith('._')
}

function sanitizeDirCandidate(raw) {
  if (typeof raw !== 'string') return ''
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\0]+/gu, '-')
    .replace(/\s+/gu, '-')
    .replace(/^\.+|\.+$/gu, '')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 96)
  return isSafeDirName(cleaned) ? cleaned : ''
}

function resolveArchiveLayout(rawFiles) {
  const filtered = new Map()
  for (const [path, bytes] of rawFiles) {
    if (isArchiveJunkPath(path)) continue
    filtered.set(path, bytes)
  }
  if (filtered.size === 0) {
    throw Object.assign(new CapabilityError('empty-skill-archive', 'ZIP 包内没有可用的技能文件。'), { status: 400 })
  }

  if (filtered.has('SKILL.md')) {
    return { topDir: '', files: filtered }
  }

  const topSegments = new Set()
  for (const path of filtered.keys()) {
    const slash = path.indexOf('/')
    if (slash <= 0) {
      topSegments.add('')
    } else {
      topSegments.add(path.slice(0, slash))
    }
  }
  if (topSegments.size === 1) {
    const [onlyTop] = topSegments
    if (onlyTop && filtered.has(`${onlyTop}/SKILL.md`)) {
      const prefix = `${onlyTop}/`
      const unwrapped = new Map()
      for (const [path, bytes] of filtered) {
        unwrapped.set(path.slice(prefix.length), bytes)
      }
      return { topDir: onlyTop, files: unwrapped }
    }
  }

  throw Object.assign(
    new CapabilityError('missing-skill-md', 'ZIP 根目录（或唯一顶层文件夹内）未找到 SKILL.md，无法作为技能导入。'),
    { status: 400 },
  )
}

export async function importExternalSkillZip(service, zipBytes, { fileName = '', overwrite = false } = {}) {
  const buffer = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes ?? [])
  if (buffer.byteLength === 0) {
    throw Object.assign(new CapabilityError('empty-skill-archive', '上传的 ZIP 文件为空。'), { status: 400 })
  }
  if (buffer.byteLength > MAX_IMPORT_ZIP_BYTES) {
    throw Object.assign(new CapabilityError('archive-too-large', '本地技能 ZIP 大小不能超过 20 MiB。'), { status: 413 })
  }

  let rawFiles
  try {
    rawFiles = readZip(buffer, {
      maxFileBytes: MAX_IMPORT_FILE_BYTES,
      maxUnpackedBytes: MAX_IMPORT_UNPACKED_BYTES,
      maxFiles: MAX_IMPORT_FILES,
    })
  } catch (error) {
    if (error instanceof ArchiveError) {
      throw Object.assign(
        new CapabilityError(error.code, error.message),
        { status: error.code === 'archive-too-large' ? 413 : 400 },
      )
    }
    throw error
  }

  const { topDir, files } = resolveArchiveLayout(rawFiles)
  const skillMdBytes = files.get('SKILL.md')
  const parsed = skillMdBytes && skillMdBytes.byteLength <= MAX_SKILL_MD_BYTES
    ? parseSkillFrontmatter(skillMdBytes.toString('utf8'))
    : { name: '', description: '', body: '', hasFrontmatter: false }

  const fileStem = basename(String(fileName || '')).replace(/\.zip$/iu, '')
  const dirName = (isSafeDirName(topDir) ? topDir : '')
    || sanitizeDirCandidate(parsed.name)
    || sanitizeDirCandidate(fileStem)
  if (!dirName) {
    throw Object.assign(
      new CapabilityError('invalid-skill-name', '无法从 ZIP 目录名、SKILL.md 或文件名推断合法的技能目录名。'),
      { status: 400 },
    )
  }

  const managedSkillIds = new Set(
    service.ledger.list()
      .filter(entry => entry.type === 'skill')
      .map(entry => entry.id),
  )
  if (managedSkillIds.has(dirName)) {
    throw Object.assign(
      new CapabilityError('managed-skill-conflict', `技能目录「${dirName}」已由能力中心托管，无法通过本地导入覆盖。`),
      { status: 409 },
    )
  }

  const activeRoot = join(service.home, 'skills')
  const targetPath = assertStrictlyInside(activeRoot, join(activeRoot, dirName))
  const existingInfo = await lstat(targetPath).catch(() => null)
  if (existingInfo) {
    if (existingInfo.isSymbolicLink()) {
      throw Object.assign(
        new CapabilityError('unsafe-path', `目标「${dirName}」是符号链接，无法通过本地导入覆盖。`),
        { status: 400 },
      )
    }
    if (overwrite !== true) {
      throw Object.assign(
        new CapabilityError('skill-target-exists', `本机已存在同名技能「${dirName}」，是否覆盖导入？`, { dirName }),
        { status: 409 },
      )
    }
  }

  const importWorkRoot = join(service.dataRoot, 'external-skill-import')
  const stageDir = join(importWorkRoot, `.stage-${randomUUID()}`)
  const backupDir = join(importWorkRoot, `.backup-${randomUUID()}`)
  let movedExisting = false
  await mkdir(stageDir, { recursive: true })
  try {
    for (const [relPath, bytes] of files) {
      const destFile = assertStrictlyInside(stageDir, join(stageDir, ...relPath.split('/')))
      await mkdir(dirname(destFile), { recursive: true })
      await writeFile(destFile, bytes, { flag: 'wx' })
    }
    await mkdir(activeRoot, { recursive: true })
    if (existingInfo) {
      await moveDirectory(targetPath, backupDir)
      movedExisting = true
    }
    await moveDirectory(stageDir, targetPath)
    if (movedExisting) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
    }
  } catch (error) {
    if (movedExisting) {
      await moveDirectory(backupDir, targetPath).catch(() => undefined)
    }
    throw new CapabilityError('skill-import-failed', `导入技能失败：${messageOf(error)}`)
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
  }

  return {
    imported: {
      id: `manual:${dirName}`,
      dirName,
      name: parsed.name || dirName,
      path: targetPath,
      overwritten: Boolean(existingInfo),
    },
    skills: await listPublicExternalSkills(service),
  }
}
