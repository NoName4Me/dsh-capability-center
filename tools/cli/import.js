import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { ID, OFFICIAL_PREFIX, PACKAGE_NAME, VERSION, pluginDescriptor, sha256 } from '../../packages/protocol/index.js'
import { MAX_NPM_UNPACKED_BYTES, readCapabilityUpload, readNpmManifest } from '../../packages/publisher/index.js'
import { parseTarGz, readZip, safeRelativePath } from '../../packages/protocol/archive.js'
import { makeCapabilityZip, zipFiles } from '../../packages/publisher/pack.js'
import { resolveExternalSource } from './resolve-source.js'

const DEFAULT_DSH_RANGE = '>=0.2.1-rc.2 <1.0.0'
const DEFAULT_VERSION = '0.1.0'
const IGNORED_NAMES = new Set(['.git', '.DS_Store', '__MACOSX', 'Thumbs.db'])

function stripArchiveSuffix(filename) {
  return String(filename ?? '').replace(/\.(?:upload\.zip|tar\.gz|tgz|zip)$/i, '')
}

function isIgnoredEntryName(name) {
  return IGNORED_NAMES.has(name) || name.startsWith('._')
}

function isPortablePath(relPath) {
  return safeRelativePath(relPath) && relPath.split('/').every(
    segment => !/[<>:"|?*]/.test(segment) && !/[. ]$/.test(segment) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment),
  )
}

export function slugifyCapabilityId(raw) {
  const normalized = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^@[^/]+\//, '')
    .replace(/\.(?:upload\.zip|tar\.gz|tgz|zip)$/i, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
  return normalized
}

export function isValidCapabilityId(id) {
  return Boolean(id && ID.test(id) && !id.startsWith(OFFICIAL_PREFIX))
}

function assertValidCapabilityId(id) {
  if (!ID.test(id ?? '')) {
    throw new Error(`无效能力 ID：${id ?? '(空)'}（仅允许小写字母、数字和连字符，以字母或数字开头，长度不超过 64）`)
  }
  if (id.startsWith(OFFICIAL_PREFIX)) {
    throw new Error(`能力 ID 不能使用保留前缀 ${OFFICIAL_PREFIX}，请通过 --id 指定自定义 ID`)
  }
}

function assertValidVersion(version) {
  if (!VERSION.test(version ?? '')) {
    throw new Error(`无效版本号：${version ?? '(空)'}（需为 SemVer，例如 0.1.0）`)
  }
}

function stripQuotes(value) {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function parseSkillFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return { hasFrontmatter: false, raw: '', fields: {}, body: markdown }
  const raw = match[1]
  const body = markdown.slice(match[0].length)
  const fields = {}
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!kv) continue
    const key = kv[1]
    let val = kv[2].trim()
    if (val === '|' || val === '>' || val === '|-' || val === '>-') {
      const block = []
      while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
        i += 1
        block.push(lines[i].trim())
      }
      val = block.join(' ').trim()
    } else {
      val = stripQuotes(val)
    }
    fields[key] = val
  }
  return { hasFrontmatter: true, raw, fields, body }
}

function firstBodyParagraph(body) {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('---')) continue
    return line.replace(/^[*-]\s+/, '').slice(0, 200)
  }
  return ''
}

function sanitizeSingleLineYamlValue(value) {
  return String(value ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function rewriteSkillMarkdown(markdown, id, description) {
  const parsed = parseSkillFrontmatter(markdown)
  const cleanDesc = sanitizeSingleLineYamlValue(description)
  if (!parsed.hasFrontmatter) {
    return `---\nname: ${id}\ndescription: ${cleanDesc}\n---\n\n${markdown.replace(/^\r?\n+/, '')}`
  }
  const lines = parsed.raw.split(/\r?\n/)
  const nextLines = []
  let hasName = false
  let hasDescription = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^name:\s*/.test(line)) {
      nextLines.push(`name: ${id}`)
      hasName = true
      continue
    }
    if (/^description:\s*/.test(line)) {
      const val = line.replace(/^description:\s*/, '').trim()
      if (val === '|' || val === '>' || val === '|-' || val === '>-') {
        while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) i += 1
      }
      nextLines.push(`description: ${cleanDesc}`)
      hasDescription = true
      continue
    }
    nextLines.push(line)
  }
  if (!hasName) nextLines.unshift(`name: ${id}`)
  if (!hasDescription) nextLines.push(`description: ${cleanDesc}`)
  return `---\n${nextLines.join('\n')}\n---\n${parsed.body}`
}

async function collectDirectoryFiles(rootDir, options = {}) {
  const { includeNodeModules = false } = options
  const files = new Map()
  async function walk(currentDir, prefix) {
    const entries = await readdir(currentDir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (isIgnoredEntryName(entry.name)) continue
      if (!includeNodeModules && entry.name === 'node_modules') continue
      if (entry.isSymbolicLink()) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, rel)
      } else if (entry.isFile()) {
        if (prefix === '' && (entry.name.endsWith('.upload.zip') || entry.name.endsWith('.tgz'))) continue
        files.set(rel, await readFile(fullPath))
      }
    }
  }
  await walk(rootDir, '')
  return files
}

function filterExternalArchiveFiles(rawFiles, options = {}) {
  const { includeNodeModules = false } = options
  const filtered = new Map()
  for (const [rawPath, body] of rawFiles) {
    const normalized = rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
    if (!normalized) continue
    const segments = normalized.split('/')
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) continue
    if (segments.some(seg => IGNORED_NAMES.has(seg) || (!includeNodeModules && seg === 'node_modules'))) continue
    if (segments[segments.length - 1].startsWith('._')) continue
    filtered.set(normalized, body)
  }
  return filtered
}

function unwrapPackageRoot(files) {
  if (files.has('package.json')) return { prefix: '', files }
  const topDirs = new Set([...files.keys()].map(p => (p.includes('/') ? p.slice(0, p.indexOf('/')) : '')))
  if (topDirs.size === 1) {
    const [onlyDir] = topDirs
    if (onlyDir && files.has(`${onlyDir}/package.json`)) {
      const prefix = `${onlyDir}/`
      const unwrapped = new Map()
      for (const [rel, body] of files) {
        if (rel.startsWith(prefix)) unwrapped.set(rel.slice(prefix.length), body)
      }
      return { prefix, files: unwrapped }
    }
  }
  return null
}

function tryParseJson(bytes) {
  try {
    const parsed = JSON.parse(bytes.toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function hasPluginBundledSkill(files) {
  if (!files) return false
  for (const rel of files.keys()) {
    if (rel === 'node_modules' || rel.startsWith('node_modules/')) continue
    if (/(?:^|\/)SKILL\.md$/i.test(rel)) return true
  }
  return false
}

function locateSkillRoot(files) {
  const skillMdPaths = [...files.keys()].filter(p => /(?:^|\/)SKILL\.md$/i.test(p))
  if (skillMdPaths.length === 0) return null
  if (skillMdPaths.includes('SKILL.md') || skillMdPaths.some(p => p.toLowerCase() === 'skill.md')) {
    return { prefix: '', skillMdPath: skillMdPaths.find(p => p.toLowerCase() === 'skill.md') }
  }
  const topDirs = new Set([...files.keys()].map(p => p.split('/')[0]))
  if (topDirs.size === 1) {
    const onlyDir = [...topDirs][0]
    const match = skillMdPaths.find(p => p.toLowerCase() === `${onlyDir.toLowerCase()}/skill.md`)
    if (match) return { prefix: `${onlyDir}/`, skillMdPath: match }
  }
  if (skillMdPaths.length > 1) {
    const dirs = skillMdPaths.map(p => dirname(p)).sort()
    throw new Error(`检测到多个技能目录（${dirs.join('、')}），请直接指定单个技能子目录进行导入`)
  }
  const single = skillMdPaths[0]
  const dirPrefix = single.slice(0, single.lastIndexOf('/') + 1)
  return { prefix: dirPrefix, skillMdPath: single }
}

function createRawTarHeader(name, prefix, size, type = '0') {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  if (prefix) header.write(prefix, 345, 155, 'utf8')
  let checksum = 0
  for (let i = 0; i < 512; i += 1) checksum += header[i]
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function createPaxPathEntry(entryPath) {
  const suffix = ` path=${entryPath}\n`
  let len = Buffer.byteLength(suffix, 'utf8') + 1
  while (true) {
    const record = `${len}${suffix}`
    const actual = Buffer.byteLength(record, 'utf8')
    if (actual === len) {
      const payload = Buffer.from(record, 'utf8')
      const paxName = `PaxHeader/${posix.basename(entryPath)}`
      const header = createRawTarHeader(paxName, '', payload.length, 'x')
      const remainder = payload.length % 512
      const pad = remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - remainder, 0)
      return Buffer.concat([header, payload, pad])
    }
    len = actual
  }
}

function createTarEntryHeaders(entryPath, size) {
  const pathBytes = Buffer.from(entryPath, 'utf8')
  if (pathBytes.length <= 100) {
    return [createRawTarHeader(entryPath, '', size, '0')]
  }
  const splitAt = entryPath.lastIndexOf('/')
  if (splitAt > 0) {
    const prefix = entryPath.slice(0, splitAt)
    const name = entryPath.slice(splitAt + 1)
    if (Buffer.byteLength(name, 'utf8') <= 100 && Buffer.byteLength(prefix, 'utf8') <= 155) {
      return [createRawTarHeader(name, prefix, size, '0')]
    }
  }
  const fallbackName = `package/${posix.basename(entryPath)}`
  return [createPaxPathEntry(entryPath), createRawTarHeader(fallbackName, '', size, '0')]
}

export function packNpmTarballFromFiles(filesMap) {
  const chunks = []
  const seenLower = new Set()
  for (const [relPath, body] of [...filesMap].sort(([a], [b]) => a.localeCompare(b))) {
    const entryPath = `package/${relPath}`
    if (!isPortablePath(entryPath)) throw new Error(`插件包含不安全或跨平台不兼容路径：${relPath}`)
    const lower = entryPath.toLowerCase()
    if (seenLower.has(lower)) throw new Error(`插件包含大小写冲突的重复路径：${relPath}`)
    seenLower.add(lower)
    chunks.push(...createTarEntryHeaders(entryPath, body.length))
    chunks.push(body)
    const remainder = body.length % 512
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

function extractSkillDefaults(files, sourceName, meta = {}) {
  const located = locateSkillRoot(files)
  if (!located) throw new Error('未在源目录或压缩包中找到 SKILL.md')
  const rawSkillMd = files.get(located.skillMdPath).toString('utf8')
  const parsed = parseSkillFrontmatter(rawSkillMd)
  const rawName = parsed.fields.name || sourceName
  const id = slugifyCapabilityId(rawName)
  const name = (parsed.fields.title ?? parsed.fields.name ?? id).trim() || id
  const rawVersion = (parsed.fields.version ?? meta.fallbackVersion ?? '').trim()
  const hasUpstreamVersion = Boolean(rawVersion && VERSION.test(rawVersion))
  const version = hasUpstreamVersion ? rawVersion : DEFAULT_VERSION
  const description = (
    parsed.fields.description
    || firstBodyParagraph(parsed.body)
    || meta.fallbackDescription
    || `${name} 外部导入技能。`
  ).trim()

  const autoFixes = []
  if (!parsed.hasFrontmatter) autoFixes.push('原 SKILL.md 缺少 frontmatter，打包时将自动补全 name 与 description')
  else if (parsed.fields.name && parsed.fields.name !== id) {
    autoFixes.push(`SKILL.md frontmatter name ("${parsed.fields.name}") 将规范化为 "${id}"`)
  }
  if (located.prefix) autoFixes.push(`已自动剥离外层包裹目录 "${located.prefix}"`)

  const fileList = [...files.keys()]
    .filter(rel => !located.prefix || rel.startsWith(located.prefix))
    .map(rel => (located.prefix ? rel.slice(located.prefix.length) : rel))
    .filter(Boolean)

  return {
    kind: 'skill',
    id,
    idValid: isValidCapabilityId(id),
    rawName,
    name,
    version,
    hasUpstreamVersion,
    description,
    dshRange: DEFAULT_DSH_RANGE,
    category: '',
    changelog: '',
    packageName: null,
    fileCount: fileList.length,
    dependencies: [],
    autoFixes,
  }
}

function readTarGzEntries(tgzBytes, options = {}) {
  const { stripPackagePrefix = false } = options
  const entries = parseTarGz(tgzBytes, { maxUnpackedBytes: MAX_NPM_UNPACKED_BYTES })
  const files = new Map()
  for (const entry of entries) {
    if (entry.type !== '' && entry.type !== '0') continue
    const normalized = entry.path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
    if (!normalized || normalized.split('/').some(seg => !seg || seg === '.' || seg === '..')) continue
    const key = stripPackagePrefix ? normalized.replace(/^package\//, '') : normalized
    if (key) files.set(key, entry.body)
  }
  return files
}

function extractPluginLocaleMeta(files) {
  if (!files) return { title: '', description: '' }
  const lowerMap = new Map()
  for (const [k, v] of files) lowerMap.set(k.toLowerCase(), v)
  const candidates = ['locale/zh.json', 'locale/zh-cn.json', 'locale/zh-hans.json', 'locale/en.json']
  let title = ''
  let description = ''
  for (const rel of candidates) {
    const buf = lowerMap.get(rel)
    if (!buf) continue
    try {
      const parsed = JSON.parse(buf.toString('utf8'))
      const t = (parsed?.meta?.title ?? parsed?.title ?? '').trim()
      const d = (parsed?.meta?.description ?? parsed?.description ?? '').trim()
      if (!title && t) title = t
      if (!description && d) description = d
      if (title && description) break
    } catch {
      // ignore malformed locale file
    }
  }
  return { title, description }
}

function extractPluginDefaults(manifest, options = {}) {
  const { isDir = false, files = null } = options
  const meta = manifest.capability ?? {}
  const localeMeta = extractPluginLocaleMeta(files)
  const rawName = meta.id ?? manifest.name?.split('/').at(-1) ?? ''
  const derivedId = slugifyCapabilityId(rawName)
  const name = (meta.title ?? meta.name ?? localeMeta.title ?? manifest.displayName ?? manifest.name ?? derivedId).trim()
  const hasUpstreamVersion = Boolean(manifest.version && VERSION.test(manifest.version))
  const version = hasUpstreamVersion ? manifest.version : DEFAULT_VERSION
  const description = (meta.description ?? localeMeta.description ?? manifest.description ?? `${name} 外部导入插件。`).trim()
  const requiredDeps = Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.optionalDependencies ?? {}) })

  const autoFixes = []
  if (isDir) {
    if (!manifest.engines?.dsh) autoFixes.push(`原 package.json 缺少 engines.dsh，打包时将自动补全为 "${DEFAULT_DSH_RANGE}"`)
    if (!manifest.dsh?.bundle?.patch && files?.has('cordis.patch.yml')) {
      autoFixes.push('原 package.json 缺少 dsh.bundle.patch，打包时将自动绑定根目录 cordis.patch.yml')
    }
    if (requiredDeps.length > 0) {
      const existingBundled = manifest.bundleDependencies ?? manifest.bundledDependencies
      if (existingBundled !== true && (!Array.isArray(existingBundled) || requiredDeps.some(dep => !existingBundled.includes(dep)))) {
        autoFixes.push(`将自动补全 bundleDependencies（${requiredDeps.join(', ')}）以满足离线安装校验`)
      }
    }
  }

  return {
    kind: 'plugin',
    id: derivedId,
    idValid: isValidCapabilityId(derivedId),
    rawName: manifest.name ?? rawName,
    name,
    version,
    hasUpstreamVersion,
    description,
    dshRange: manifest.engines?.dsh || DEFAULT_DSH_RANGE,
    category: meta.category === 'mcp' ? 'mcp' : '',
    changelog: typeof meta.changelog === 'string' ? meta.changelog : '',
    packageName: manifest.name ?? null,
    fileCount: files ? files.size : null,
    dependencies: requiredDeps,
    hasBundledSkill: hasPluginBundledSkill(files),
    autoFixes,
  }
}

function buildSkillUpload(files, sourceName, options = {}, meta = {}) {
  const located = locateSkillRoot(files)
  if (!located) throw new Error('未在源目录或压缩包中找到 SKILL.md')
  const rawSkillMd = files.get(located.skillMdPath).toString('utf8')
  const parsed = parseSkillFrontmatter(rawSkillMd)

  const id = options.id
    ? options.id.trim()
    : slugifyCapabilityId(parsed.fields.name || sourceName)
  assertValidCapabilityId(id)

  const version = (options.version ?? parsed.fields.version ?? meta.fallbackVersion ?? DEFAULT_VERSION).trim()
  assertValidVersion(version)

  const name = (options.name ?? parsed.fields.title ?? parsed.fields.name ?? id).trim() || id
  const description = (
    options.description
    || parsed.fields.description
    || firstBodyParagraph(parsed.body)
    || meta.fallbackDescription
    || `${name} 外部导入技能。`
  ).trim()
  const dshRange = (options.dshRange ?? DEFAULT_DSH_RANGE).trim()

  const normalizedSkillMd = rewriteSkillMarkdown(rawSkillMd, id, description)
  const innerFiles = new Map()
  for (const [relPath, body] of files) {
    if (located.prefix && !relPath.startsWith(located.prefix)) continue
    let stripped = located.prefix ? relPath.slice(located.prefix.length) : relPath
    if (!stripped) continue
    if (stripped.toLowerCase() === 'skill.md') stripped = 'SKILL.md'
    const targetPath = posix.join(id, stripped)
    if (!isPortablePath(targetPath)) {
      throw new Error(`技能包含不安全或跨平台不兼容路径：${stripped}`)
    }
    innerFiles.set(targetPath, stripped === 'SKILL.md' ? Buffer.from(normalizedSkillMd, 'utf8') : body)
  }

  const innerZip = zipFiles(innerFiles)
  const artifactPath = `payload/${id}-${version}.zip`
  const item = {
    id,
    type: 'skill',
    name,
    version,
    description,
    compatibility: { dsh: dshRange },
    artifact: { path: artifactPath, sha256: sha256(innerZip), bytes: innerZip.length },
    checks: [{ type: 'skill-discovery', name: id }],
    dependencies: [],
    usage: {
      steps: ['在能力中心安装该技能。', `在 DSH 对话中直接调用 ${id}。`],
      inputs: '按技能说明提供输入文本或文件。',
      output: '由技能生成对应结果。',
      example: `请使用 ${id} 帮我完成相关任务。`,
    },
    trial: { prompt: `请介绍 ${name} 技能的使用方法并给出一个示例。` },
    ...(options.category === 'mcp' ? { category: 'mcp' } : {}),
    ...(options.changelog ? { changelog: options.changelog.slice(0, 4000) } : {}),
  }

  const upload = makeCapabilityZip(item, new Map([[artifactPath, innerZip]]))
  return {
    kind: 'skill',
    item,
    upload,
    notes: [
      ...(parsed.fields.name && parsed.fields.name !== id ? [`已将 SKILL.md frontmatter name 从 "${parsed.fields.name}" 规范化为 "${id}"`] : []),
      ...(!parsed.hasFrontmatter ? ['原 SKILL.md 缺少 frontmatter，已自动补全 name 与 description'] : []),
    ],
  }
}

function buildPluginUploadFromTarball(tarballBytes, options = {}) {
  const manifest = readNpmManifest(tarballBytes)
  const localeMeta = extractPluginLocaleMeta(readTarGzEntries(tarballBytes, { stripPackagePrefix: true }))
  const overlay = {}
  if (options.id) overlay.id = options.id.trim()
  const resolvedTitle = options.name?.trim() || manifest.capability?.title || manifest.capability?.name || localeMeta.title || manifest.displayName
  if (resolvedTitle) overlay.title = resolvedTitle.trim()
  const resolvedDesc = options.description?.trim() || manifest.capability?.description || localeMeta.description
  if (resolvedDesc) overlay.description = resolvedDesc.trim()
  if (options.category === 'mcp') overlay.category = 'mcp'
  if (options.changelog) overlay.changelog = options.changelog

  const descriptor = pluginDescriptor(manifest, overlay)
  const artifactPath = `payload/${descriptor.id}-${descriptor.version}.tgz`
  const item = {
    ...descriptor,
    artifact: { path: artifactPath, sha256: sha256(tarballBytes), bytes: tarballBytes.length },
  }
  const upload = makeCapabilityZip(item, new Map([[artifactPath, tarballBytes]]))
  return { kind: 'plugin', item, upload, notes: [] }
}

function buildPluginUploadFromFiles(sourceFiles, options = {}) {
  const files = new Map(sourceFiles)
  const pkgBytes = files.get('package.json')
  if (!pkgBytes) throw new Error('插件目录缺少 package.json')
  const rawPkg = JSON.parse(pkgBytes.toString('utf8'))
  const manifest = structuredClone(rawPkg)
  const notes = []

  if (!PACKAGE_NAME.test(manifest.name ?? '')) {
    throw new Error(`插件 package.json 缺少有效的 name 字段：${manifest.name ?? '(空)'}`)
  }
  if (options.version) {
    assertValidVersion(options.version)
    manifest.version = options.version.trim()
  }
  if (!VERSION.test(manifest.version ?? '')) {
    throw new Error(`插件 package.json 缺少有效的 version 字段：${manifest.version ?? '(空)'}`)
  }
  if (!manifest.engines?.dsh) {
    manifest.engines = { ...(manifest.engines ?? {}), dsh: (options.dshRange ?? DEFAULT_DSH_RANGE).trim() }
    notes.push(`原 package.json 缺少 engines.dsh，已在打包制品中补全为 "${manifest.engines.dsh}"`)
  } else if (options.dshRange) {
    manifest.engines = { ...manifest.engines, dsh: options.dshRange.trim() }
  }

  if (!manifest.dsh?.bundle?.patch) {
    if (files.has('cordis.patch.yml')) {
      manifest.dsh = { ...(manifest.dsh ?? {}), bundle: { ...(manifest.dsh?.bundle ?? {}), patch: './cordis.patch.yml' } }
      notes.push('原 package.json 缺少 dsh.bundle.patch，已自动绑定根目录 cordis.patch.yml')
    } else {
      throw new Error('插件目录缺少 dsh.bundle.patch 声明，且根目录未找到 cordis.patch.yml')
    }
  }

  const requiredDeps = Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.optionalDependencies ?? {}) })
  if (requiredDeps.length > 0) {
    const existingBundled = manifest.bundleDependencies ?? manifest.bundledDependencies
    if (existingBundled !== true && (!Array.isArray(existingBundled) || requiredDeps.some(dep => !existingBundled.includes(dep)))) {
      manifest.bundleDependencies = requiredDeps
      notes.push(`已自动补全 bundleDependencies（${requiredDeps.join(', ')}）以满足离线安装校验`)
    }
  } else {
    for (const relPath of [...files.keys()]) {
      if (relPath.startsWith('node_modules/')) files.delete(relPath)
    }
  }

  if (!manifest.description && !options.description) {
    manifest.description = `${options.name || manifest.name} 外部导入插件。`
  }

  files.set('package.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'))
  const tarballBytes = packNpmTarballFromFiles(files)
  const result = buildPluginUploadFromTarball(tarballBytes, options)
  result.notes.push(...notes)
  return result
}

async function buildPluginUploadFromDir(dirPath, options = {}) {
  const files = await collectDirectoryFiles(dirPath, { includeNodeModules: true })
  return buildPluginUploadFromFiles(files, options)
}

async function writeUploadResult(built, options = {}) {
  const outPath = resolve(options.out || `${built.item.id}-${built.item.version}.upload.zip`)
  if (!options.dryRun && !options.inMemory) {
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, built.upload, { flag: options.force ? 'w' : 'wx' })
  }
  return {
    kind: built.kind,
    id: built.item.id,
    name: built.item.name,
    version: built.item.version,
    outputPath: (options.dryRun || options.inMemory) ? null : outPath,
    bytes: built.upload.length,
    sha256: sha256(built.upload),
    notes: built.notes,
    item: built.item,
    ...(options.inMemory ? { upload: built.upload } : {}),
  }
}

function prepareFromArchiveFiles(rawFiles, { sourceKind, sourceName, cleanup, rawTarballBytes = null }) {
  const archiveFiles = filterExternalArchiveFiles(rawFiles, { includeNodeModules: true })
  const pkgRoot = unwrapPackageRoot(archiveFiles)
  const pkg = pkgRoot ? tryParseJson(pkgRoot.files.get('package.json')) : null
  const looksLikePlugin = Boolean(pkg && (pkg.dsh?.bundle?.patch || pkgRoot.files.has('cordis.patch.yml')))

  if (looksLikePlugin) {
    if (rawTarballBytes && pkgRoot.prefix === 'package/' && pkg.dsh?.bundle?.patch) {
      const manifest = readNpmManifest(rawTarballBytes)
      return {
        sourceKind,
        alreadyUploadZip: false,
        isTarball: true,
        defaults: extractPluginDefaults(manifest, { isDir: false, files: pkgRoot.files }),
        cleanup,
        finalize: async finalOpts => writeUploadResult(buildPluginUploadFromTarball(rawTarballBytes, finalOpts), finalOpts),
      }
    }
    return {
      sourceKind,
      alreadyUploadZip: false,
      isTarball: false,
      defaults: extractPluginDefaults(pkg, { isDir: true, files: pkgRoot.files }),
      cleanup,
      finalize: async finalOpts => writeUploadResult(buildPluginUploadFromFiles(pkgRoot.files, finalOpts), finalOpts),
    }
  }

  const skillFiles = filterExternalArchiveFiles(rawFiles, { includeNodeModules: false })
  if (locateSkillRoot(skillFiles)) {
    const effectiveSourceName = (typeof pkg?.name === 'string' && pkg.name.trim()) ? pkg.name.trim() : sourceName
    const skillMeta = {
      fallbackVersion: typeof pkg?.version === 'string' && VERSION.test(pkg.version.trim()) ? pkg.version.trim() : undefined,
      fallbackDescription: typeof pkg?.description === 'string' && pkg.description.trim() ? pkg.description.trim() : undefined,
    }
    return {
      sourceKind,
      alreadyUploadZip: false,
      isTarball: false,
      defaults: extractSkillDefaults(skillFiles, effectiveSourceName, skillMeta),
      cleanup,
      finalize: async finalOpts => writeUploadResult(buildSkillUpload(skillFiles, effectiveSourceName, finalOpts, skillMeta), finalOpts),
    }
  }

  if (pkgRoot) {
    throw new Error('该压缩包包含 package.json，但既不是 DSH 插件（缺少 dsh.bundle.patch / cordis.patch.yml），也不包含 SKILL.md')
  }
  throw new Error('无法识别压缩包类型：未找到 SKILL.md（技能）或 package.json（DSH 插件）')
}

export async function prepareExternalCapability(sourceArg, options = {}) {
  const resolved = await resolveExternalSource(sourceArg, { onStatus: options.onStatus })
  try {
    const sourcePath = resolved.localPath
    const info = await stat(sourcePath)

    if (info.isDirectory()) {
      const files = await collectDirectoryFiles(sourcePath, { includeNodeModules: false })
      if (files.has('package.json')) {
        const pkg = tryParseJson(files.get('package.json'))
        const looksLikePlugin = Boolean(pkg && (pkg.dsh?.bundle?.patch || files.has('cordis.patch.yml')))
        if (looksLikePlugin) {
          return {
            sourceKind: resolved.sourceKind,
            alreadyUploadZip: false,
            isTarball: false,
            defaults: extractPluginDefaults(pkg, { isDir: true, files }),
            cleanup: resolved.cleanup,
            finalize: async finalOpts => writeUploadResult(await buildPluginUploadFromDir(sourcePath, finalOpts), finalOpts),
          }
        }
        if (locateSkillRoot(files)) {
          const sourceName = (typeof pkg?.name === 'string' && pkg.name.trim()) ? pkg.name.trim() : basename(sourcePath)
          const skillMeta = {
            fallbackVersion: typeof pkg?.version === 'string' && VERSION.test(pkg.version.trim()) ? pkg.version.trim() : undefined,
            fallbackDescription: typeof pkg?.description === 'string' && pkg.description.trim() ? pkg.description.trim() : undefined,
          }
          return {
            sourceKind: resolved.sourceKind,
            alreadyUploadZip: false,
            isTarball: false,
            defaults: extractSkillDefaults(files, sourceName, skillMeta),
            cleanup: resolved.cleanup,
            finalize: async finalOpts => writeUploadResult(buildSkillUpload(files, sourceName, finalOpts, skillMeta), finalOpts),
          }
        }
        throw new Error('该目录包含 package.json，但既不是 DSH 插件（缺少 dsh.bundle.patch / cordis.patch.yml），也不包含 SKILL.md')
      }
      if (locateSkillRoot(files)) {
        const sourceName = basename(sourcePath)
        return {
          sourceKind: resolved.sourceKind,
          alreadyUploadZip: false,
          isTarball: false,
          defaults: extractSkillDefaults(files, sourceName),
          cleanup: resolved.cleanup,
          finalize: async finalOpts => writeUploadResult(buildSkillUpload(files, sourceName, finalOpts), finalOpts),
        }
      }
      throw new Error('无法识别目录类型：未找到 SKILL.md（技能）或 package.json（DSH 插件）')
    }

    if (info.isFile()) {
      const lower = sourcePath.toLowerCase()
      const rawBytes = await readFile(sourcePath)
      const sourceName = stripArchiveSuffix(basename(sourcePath))
      if (lower.endsWith('.tgz') || lower.endsWith('.tar.gz')) {
        const tarFiles = readTarGzEntries(rawBytes)
        return prepareFromArchiveFiles(tarFiles, {
          sourceKind: resolved.sourceKind,
          sourceName,
          cleanup: resolved.cleanup,
          rawTarballBytes: rawBytes,
        })
      }
      if (lower.endsWith('.zip')) {
        const rawZipFiles = readZip(rawBytes)
        const zipEntries = filterExternalArchiveFiles(rawZipFiles)
        if (zipEntries.has('capability.json')) {
          const parsed = readCapabilityUpload(rawBytes)
          return {
            sourceKind: resolved.sourceKind,
            alreadyUploadZip: true,
            isTarball: false,
            defaults: {
              kind: parsed.item.type,
              id: parsed.item.id,
              idValid: true,
              rawName: parsed.item.id,
              name: parsed.item.name,
              version: parsed.item.version,
              hasUpstreamVersion: true,
              description: parsed.item.description,
              dshRange: parsed.item.compatibility?.dsh ?? DEFAULT_DSH_RANGE,
              category: parsed.item.category ?? '',
              changelog: parsed.item.changelog ?? '',
              packageName: parsed.item.install?.packageName ?? null,
              fileCount: zipEntries.size,
              dependencies: [],
              autoFixes: [],
            },
            cleanup: resolved.cleanup,
            finalize: async finalOpts => ({
              kind: parsed.item.type,
              alreadyUploadZip: true,
              id: parsed.item.id,
              name: parsed.item.name,
              version: parsed.item.version,
              outputPath: finalOpts?.inMemory ? null : sourcePath,
              bytes: rawBytes.length,
              sha256: sha256(rawBytes),
              notes: ['输入文件本身已是符合协议的能力上传包（.upload.zip），无需转换'],
              item: parsed.item,
              ...(finalOpts?.inMemory ? { upload: rawBytes } : {}),
            }),
          }
        }
        return prepareFromArchiveFiles(rawZipFiles, {
          sourceKind: resolved.sourceKind,
          sourceName,
          cleanup: resolved.cleanup,
        })
      }
      throw new Error(`不支持的文件格式：${basename(sourcePath)}（仅支持目录、.zip 技能/插件包或 .tgz/.tar.gz 压缩包）`)
    }

    throw new Error(`不支持的源路径类型：${sourcePath}`)
  } catch (error) {
    await resolved.cleanup()
    throw error
  }
}

export async function importExternalCapability(sourceArg, options = {}) {
  const prepared = await prepareExternalCapability(sourceArg, options)
  try {
    return await prepared.finalize(options)
  } finally {
    await prepared.cleanup()
  }
}
