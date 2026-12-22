import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parseTarGz, readZip } from '../../packages/protocol/archive.js'
import { MAX_NPM_UNPACKED_BYTES, MAX_UPLOAD_BYTES, readNpmManifest, validateBundle } from '../../packages/publisher/index.js'

const execFileAsync = promisify(execFile)
const NPM_SPEC = /^(?:npm:)?(?:@[a-z0-9][a-z0-9._-]{0,100}\/)?[a-z0-9][a-z0-9._-]{0,100}(?:@[^\s]+)?$/i

export function classifySource(rawInput) {
  const input = String(rawInput ?? '').trim()
  if (!input) return { kind: 'empty', value: '' }

  if (/^https?:\/\//i.test(input)) {
    const gh = parseGitHubUrl(input)
    if (gh) return { kind: 'github', value: input, github: gh }
    return { kind: 'url', value: input }
  }

  const looksExplicitLocal = (
    input.startsWith('.')
    || input.startsWith('/')
    || input.startsWith('~')
    || /^[A-Za-z]:[\\/]/.test(input)
    || /\.(?:zip|tgz|tar\.gz)$/i.test(input)
  )
  if (looksExplicitLocal || existsSync(resolve(input))) {
    return { kind: 'local', value: resolve(input) }
  }

  if (NPM_SPEC.test(input)) {
    return { kind: 'npm', value: input.replace(/^npm:/i, '') }
  }

  return { kind: 'local', value: resolve(input) }
}

export function parseGitHubUrl(rawUrl) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') return null
  const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/')
  if (parts.length < 2) return null
  const [owner, rawRepo, mode, ref, ...rest] = parts
  const repo = rawRepo.replace(/\.git$/i, '')
  if (!owner || !repo) return null
  // Direct release / archive downloads should be handled as regular file URLs
  if (mode === 'releases' || mode === 'archive' || mode === 'raw') return null
  if (mode === 'tree' && ref) {
    return { owner, repo, ref, subpath: rest.join('/') }
  }
  if (!mode) {
    return { owner, repo, ref: null, subpath: '' }
  }
  return null
}

async function fetchBufferWithLimit(url, maxBytes = MAX_UPLOAD_BYTES) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) {
    throw new Error(`下载失败（HTTP ${response.status}）：${url}`)
  }
  const declaredLength = Number(response.headers.get('content-length') ?? 0)
  if (declaredLength > maxBytes) {
    throw new Error(`远程文件超过上限（${Math.round(maxBytes / 1024 / 1024)} MiB）：${url}`)
  }
  const chunks = []
  let total = 0
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`远程文件超过上限（${Math.round(maxBytes / 1024 / 1024)} MiB）：${url}`)
      }
      chunks.push(Buffer.from(value))
    }
  } else {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.length > maxBytes) throw new Error(`远程文件超过上限（${Math.round(maxBytes / 1024 / 1024)} MiB）`)
    chunks.push(buf)
  }
  return {
    bytes: Buffer.concat(chunks),
    contentDisposition: response.headers.get('content-disposition') ?? '',
    finalUrl: response.url || url,
  }
}

function inferRemoteFilename(finalUrl, contentDisposition, bytes) {
  const cdMatch = /filename\*?=(?:UTF-8''|")?([^";\r\n]+)/i.exec(contentDisposition)
  if (cdMatch) {
    const decoded = decodeURIComponent(cdMatch[1].replace(/^["']|["']$/g, '').trim())
    if (decoded) return basename(decoded)
  }
  try {
    const pathname = new URL(finalUrl).pathname
    const last = basename(pathname)
    if (last && /\.(?:zip|tgz|tar\.gz)$/i.test(last)) return last
  } catch {
    // ignore
  }
  if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) return 'downloaded.zip'
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return 'downloaded.tgz'
  return 'downloaded.bin'
}

function extractTarGzEntries(tgzBytes) {
  const entries = parseTarGz(tgzBytes, { maxUnpackedBytes: MAX_NPM_UNPACKED_BYTES })
  const files = []
  for (const entry of entries) {
    if (entry.type !== '' && entry.type !== '0') continue
    const relPath = entry.path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
    if (!relPath || relPath.split('/').some(part => part === '' || part === '.' || part === '..')) continue
    files.push({ relPath, body: entry.body })
  }
  return files
}

async function hydrateTarballDepsIfNeeded(tgzPath, workDir, onStatus) {
  const bytes = await readFile(tgzPath)
  const files = extractTarGzEntries(bytes)
  const pkgEntry = files.find(entry => entry.relPath === 'package/package.json')
  if (!pkgEntry) return tgzPath
  let pkg
  try {
    pkg = JSON.parse(pkgEntry.body.toString('utf8'))
  } catch {
    return tgzPath
  }
  const looksLikePlugin = Boolean(
    pkg?.dsh?.bundle?.patch
    || files.some(entry => entry.relPath === 'package/cordis.patch.yml'),
  )
  if (!looksLikePlugin) return tgzPath

  const manifest = readNpmManifest(bytes)
  const required = Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.optionalDependencies ?? {}) })
  const externalPeers = Object.keys(manifest.peerDependencies ?? {}).filter(name => (
    !name.startsWith('@deepseek-ai/')
    && name !== 'react'
    && name !== 'react-dom'
    && manifest.peerDependenciesMeta?.[name]?.optional !== true
  ))
  if (required.length === 0 && externalPeers.length === 0) return tgzPath

  // Check if tarball already passes offline bundle validation
  try {
    validateBundle(bytes, {
      version: manifest.version,
      install: { packageName: manifest.name },
      compatibility: { dsh: manifest.engines?.dsh ?? '>=0.2.1-rc.2 <1.0.0' },
    })
    return tgzPath
  } catch {
    // Needs dependency hydration
  }

  const missingNames = [...new Set([...required, ...externalPeers])]
  onStatus?.(`检测到插件存在未内联依赖（${missingNames.join(', ')}），正在拉取离线依赖…`)
  const unpackRoot = join(workDir, 'unpacked')
  for (const file of files) {
    const target = join(unpackRoot, file.relPath)
    await mkdir(resolve(target, '..'), { recursive: true })
    await writeFile(target, file.body)
  }
  const pkgDir = join(unpackRoot, 'package')
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  try {
    await execFileAsync(npmCmd, ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: pkgDir,
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (error) {
    const detail = error?.stderr?.toString?.() || error?.message || String(error)
    throw new Error(`自动安装插件离线依赖失败，请确认当前环境可访问 npm 仓库：\n${detail.trim()}`)
  }
  return pkgDir
}

export async function resolveExternalSource(rawInput, options = {}) {
  const { onStatus } = options
  const classified = classifySource(rawInput)
  if (classified.kind === 'empty') {
    throw new Error('请指定外部能力源（本地目录 / .zip / .tgz / npm 包名 / 下载 URL 或 GitHub 链接）')
  }

  if (classified.kind === 'local') {
    return {
      localPath: classified.value,
      sourceKind: 'local',
      originalSource: rawInput,
      cleanup: async () => {},
    }
  }

  const workDir = await mkdtemp(join(tmpdir(), 'dsh-cc-src-'))
  const cleanup = async () => {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }

  try {
    if (classified.kind === 'npm') {
      onStatus?.(`正在从 npm 拉取 ${classified.value}…`)
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
      const packDir = join(workDir, 'pack')
      await mkdir(packDir, { recursive: true })
      try {
        await execFileAsync(npmCmd, ['pack', classified.value, '--pack-destination', packDir], {
          cwd: workDir,
          maxBuffer: 16 * 1024 * 1024,
        })
      } catch (error) {
        const detail = error?.stderr?.toString?.() || error?.message || String(error)
        throw new Error(`npm 拉取失败（${classified.value}）：${detail.trim()}`)
      }
      const entries = (await readdir(packDir)).filter(name => name.endsWith('.tgz'))
      if (entries.length === 0) throw new Error(`npm pack 未生成 .tgz 文件：${classified.value}`)
      const tgzPath = join(packDir, entries[0])
      const resolvedPath = await hydrateTarballDepsIfNeeded(tgzPath, workDir, onStatus)
      return {
        localPath: resolvedPath,
        sourceKind: 'npm',
        originalSource: rawInput,
        cleanup,
      }
    }

    if (classified.kind === 'github') {
      const { owner, repo, ref, subpath } = classified.github
      const archiveUrl = ref
        ? `https://codeload.github.com/${owner}/${repo}/zip/${encodeURIComponent(ref)}`
        : `https://github.com/${owner}/${repo}/archive/HEAD.zip`
      onStatus?.(`正在从 GitHub 下载 ${owner}/${repo}${ref ? `@${ref}` : ''}…`)
      const { bytes } = await fetchBufferWithLimit(archiveUrl)
      const zipEntries = readZip(bytes)
      const extractDir = join(workDir, 'gh')
      for (const [entryPath, body] of zipEntries) {
        const target = join(extractDir, entryPath)
        await mkdir(resolve(target, '..'), { recursive: true })
        await writeFile(target, body)
      }
      const topDirs = await readdir(extractDir)
      const repoRoot = topDirs.length === 1 ? join(extractDir, topDirs[0]) : extractDir
      const targetPath = subpath ? join(repoRoot, ...subpath.split('/').filter(Boolean)) : repoRoot
      if (!existsSync(targetPath)) {
        throw new Error(`GitHub 仓库中未找到子路径：${subpath}`)
      }
      return {
        localPath: targetPath,
        sourceKind: 'github',
        originalSource: rawInput,
        cleanup,
      }
    }

    // Direct HTTP/HTTPS URL (.zip / .tgz / .tar.gz)
    onStatus?.(`正在下载 ${classified.value}…`)
    const { bytes, contentDisposition, finalUrl } = await fetchBufferWithLimit(classified.value)
    const fileName = inferRemoteFilename(finalUrl, contentDisposition, bytes)
    const downloadedPath = join(workDir, fileName)
    await writeFile(downloadedPath, bytes)
    let resolvedPath = downloadedPath
    if (fileName.toLowerCase().endsWith('.tgz') || fileName.toLowerCase().endsWith('.tar.gz')) {
      resolvedPath = await hydrateTarballDepsIfNeeded(downloadedPath, workDir, onStatus)
    }
    return {
      localPath: resolvedPath,
      sourceKind: 'url',
      originalSource: rawInput,
      cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}
