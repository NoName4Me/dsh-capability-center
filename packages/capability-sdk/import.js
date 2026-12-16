import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, posix, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { ID, OFFICIAL_PREFIX, PACKAGE_NAME, VERSION, pluginDescriptor, sha256 } from '../protocol/index.js'
import { readCapabilityUpload, readNpmManifest } from '../publisher/index.js'
import { readZip, safeRelativePath } from '../../apps/dsh-plugin/core/lib/archive.js'
import { makeCapabilityZip, zipFiles } from './pack.js'

const DEFAULT_DSH_RANGE = '>=0.2.1-rc.2 <1.0.0'
const DEFAULT_VERSION = '0.1.0'
const IGNORED_NAMES = new Set(['.git', '.DS_Store', '__MACOSX', 'Thumbs.db'])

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
      if (IGNORED_NAMES.has(entry.name)) continue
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

function filterExternalArchiveFiles(rawFiles) {
  const filtered = new Map()
  for (const [rawPath, body] of rawFiles) {
    const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!normalized) continue
    const segments = normalized.split('/')
    if (segments.some(seg => IGNORED_NAMES.has(seg) || seg === 'node_modules')) continue
    filtered.set(normalized, body)
  }
  return filtered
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

function createUstarHeader(entryPath, size) {
  const header = Buffer.alloc(512, 0)
  const pathBytes = Buffer.from(entryPath, 'utf8')
  let name = entryPath
  let prefix = ''
  if (pathBytes.length > 100) {
    const splitAt = entryPath.lastIndexOf('/')
    if (splitAt <= 0) throw new Error(`tar 路径过长：${entryPath}`)
    prefix = entryPath.slice(0, splitAt)
    name = entryPath.slice(splitAt + 1)
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) {
      throw new Error(`tar 路径超出 ustar 限制：${entryPath}`)
    }
  }
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  if (prefix) header.write(prefix, 345, 155, 'utf8')
  let checksum = 0
  for (let i = 0; i < 512; i += 1) checksum += header[i]
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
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
    chunks.push(createUstarHeader(entryPath, body.length))
    chunks.push(body)
    const remainder = body.length % 512
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

function buildSkillUpload(files, sourceName, options = {}) {
  const located = locateSkillRoot(files)
  if (!located) throw new Error('未在源目录或压缩包中找到 SKILL.md')
  const rawSkillMd = files.get(located.skillMdPath).toString('utf8')
  const parsed = parseSkillFrontmatter(rawSkillMd)

  const id = options.id
    ? options.id.trim()
    : slugifyCapabilityId(parsed.fields.name || sourceName)
  assertValidCapabilityId(id)

  const version = (options.version ?? parsed.fields.version ?? DEFAULT_VERSION).trim()
  assertValidVersion(version)

  const name = (options.name ?? parsed.fields.title ?? parsed.fields.name ?? id).trim() || id
  const description = (
    options.description
    || parsed.fields.description
    || firstBodyParagraph(parsed.body)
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
  const overlay = {}
  if (options.id) overlay.id = options.id.trim()
  if (options.name) overlay.title = options.name.trim()
  if (options.description) overlay.description = options.description.trim()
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

async function buildPluginUploadFromDir(dirPath, options = {}) {
  const pkgPath = join(dirPath, 'package.json')
  const rawPkg = JSON.parse(await readFile(pkgPath, 'utf8'))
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

  const files = await collectDirectoryFiles(dirPath, { includeNodeModules: true })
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

export async function importExternalCapability(sourceArg, options = {}) {
  if (!sourceArg) throw new Error('请指定外部能力源路径（技能目录 / 技能 .zip / 插件目录 / 插件 .tgz）')
  const sourcePath = resolve(sourceArg)
  const info = await stat(sourcePath)
  let built

  if (info.isDirectory()) {
    const files = await collectDirectoryFiles(sourcePath, { includeNodeModules: false })
    if (files.has('package.json')) {
      const pkg = JSON.parse(files.get('package.json').toString('utf8'))
      const looksLikePlugin = Boolean(pkg.dsh?.bundle?.patch || files.has('cordis.patch.yml'))
      if (looksLikePlugin) {
        built = await buildPluginUploadFromDir(sourcePath, options)
      } else if (locateSkillRoot(files)) {
        built = buildSkillUpload(files, basename(sourcePath), options)
      } else {
        throw new Error('该目录包含 package.json，但既不是 DSH 插件（缺少 dsh.bundle.patch / cordis.patch.yml），也不包含 SKILL.md')
      }
    } else if (locateSkillRoot(files)) {
      built = buildSkillUpload(files, basename(sourcePath), options)
    } else {
      throw new Error('无法识别目录类型：未找到 SKILL.md（技能）或 package.json（DSH 插件）')
    }
  } else if (info.isFile()) {
    const lower = sourcePath.toLowerCase()
    const rawBytes = await readFile(sourcePath)
    if (lower.endsWith('.tgz') || lower.endsWith('.tar.gz')) {
      built = buildPluginUploadFromTarball(rawBytes, options)
    } else if (lower.endsWith('.zip')) {
      const zipEntries = filterExternalArchiveFiles(readZip(rawBytes))
      if (zipEntries.has('capability.json')) {
        const parsed = readCapabilityUpload(rawBytes)
        return {
          kind: parsed.item.type,
          alreadyUploadZip: true,
          id: parsed.item.id,
          version: parsed.item.version,
          outputPath: sourcePath,
          bytes: rawBytes.length,
          sha256: sha256(rawBytes),
          notes: ['输入文件本身已是符合协议的能力上传包（.upload.zip），无需转换'],
        }
      }
      built = buildSkillUpload(zipEntries, basename(sourcePath, extname(sourcePath)), options)
    } else {
      throw new Error(`不支持的文件格式：${basename(sourcePath)}（仅支持目录、.zip 技能包或 .tgz/.tar.gz 插件包）`)
    }
  } else {
    throw new Error(`不支持的源路径类型：${sourcePath}`)
  }

  const outPath = resolve(options.out || `${built.item.id}-${built.item.version}.upload.zip`)
  if (!options.dryRun) {
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, built.upload, { flag: options.force ? 'w' : 'wx' })
  }

  return {
    kind: built.kind,
    id: built.item.id,
    name: built.item.name,
    version: built.item.version,
    outputPath: options.dryRun ? null : outPath,
    bytes: built.upload.length,
    sha256: sha256(built.upload),
    notes: built.notes,
    item: built.item,
  }
}
