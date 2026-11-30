import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'

const SAFE_COMPONENT = /^[A-Za-z0-9._-]+$/u
const TABLER_URL = /^\/npm\/@tabler\/icons@3\.45\.0\/icons\/([^/]+)\/([^/]+\.svg)$/u
const OPENMOJI_URL = /^\/npm\/openmoji@17\.0\.0\/(color|black)\/svg\/([^/]+\.svg)$/u
const SVG_ROOT = /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[^]*?-->\s*)*(?:<!doctype\s+svg[^>]*>\s*)?(?:<!--[^]*?-->\s*)*<svg(?:\s|>)/iu
const RESOURCE_ORIGINS = new Set(['https://cdn.jsdelivr.net', 'https://cdn.undraw.co'])
const SVGL_URL = /^\/gh\/pheralb\/svgl@(main|[0-9a-f]{40})\/static\/library\/([^/]+\.svg)$/u
const TABLER_ALIASES = new Map([
  ['icons/outline/brand-adobe-after-effect.svg', 'icons/outline/brand-adobe-after-effects.svg'],
])
const EXPECTED_UNAVAILABLE_TABLER = new Set([
  'example-tabler-outline/brand-kako-talk',
  'example-tabler-outline/currency-rubel',
  'example-tabler-outline/foodsteps',
  'example-tabler-outline/gender-trasvesti',
  'example-tabler-outline/ikosaedr',
  'example-tabler-outline/mood-confuzed',
  'example-tabler-outline/physotherapist',
  'example-tabler-outline/sport-billard',
  'example-tabler-filled/mood-confuzed',
])

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function safeComponent(value, label) {
  if (
    typeof value !== 'string'
    || !SAFE_COMPONENT.test(value)
    || value === '.'
    || value === '..'
    || value.startsWith('-')
    || value.includes('--')
  ) {
    throw new Error(`Univer resource ${label} is not filesystem-safe: ${String(value)}`)
  }
}

function decodeXml(value) {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
}

function npmFiles(bytes) {
  const archive = gunzipSync(bytes)
  const files = new Map()
  let offset = 0
  while (offset + 512 <= archive.byteLength) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const field = (start, length) => header.subarray(start, start + length)
      .toString('utf8')
      .replace(/\0.*$/su, '')
    const name = field(0, 100)
    const prefix = field(345, 155)
    const path = prefix === '' ? name : `${prefix}/${name}`
    const rawSize = field(124, 12).trim()
    const size = rawSize === '' ? 0 : Number.parseInt(rawSize, 8)
    const type = field(156, 1) || '0'
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid npm tar size for ${path}`)
    const bodyStart = offset + 512
    const bodyEnd = bodyStart + size
    if (bodyEnd > archive.byteLength) throw new Error(`Truncated npm tar entry: ${path}`)
    if (type === '0' || type === '') {
      if (!path.startsWith('package/')) throw new Error(`Unexpected npm tar path: ${path}`)
      files.set(path.slice('package/'.length), archive.subarray(bodyStart, bodyEnd))
    } else if (type !== '5') {
      throw new Error(`Unsupported npm tar entry type ${type}: ${path}`)
    }
    offset = bodyStart + Math.ceil(size / 512) * 512
  }
  return files
}

function resourceEntries(manifest) {
  if (!Array.isArray(manifest?.registrations)) {
    throw new Error('Univer resource manifest has no registrations')
  }
  const entries = []
  const handles = new Set()
  const destinationPaths = new Set()
  for (const registration of manifest.registrations) {
    const input = registration?.input
    const registry = input?.registryId
    safeComponent(registry, 'registry')
    if (!Array.isArray(input.resources) || input.resources.length === 0) {
      throw new Error(`Univer resource registry ${registry} has no resources`)
    }
    for (const resource of input.resources) {
      safeComponent(resource?.id, `${registry} resource`)
      const handle = `${registry}/${resource.id}`
      if (handles.has(handle)) throw new Error(`Duplicate Univer resource handle: ${handle}`)
      handles.add(handle)
      const destinationPath = `${registry}/${resource.id}.svg`
      if (destinationPaths.has(destinationPath)) {
        throw new Error(`Duplicate Univer resource cache path: ${destinationPath}`)
      }
      destinationPaths.add(destinationPath)
      const source = resource?.payload?.source
      if (resource?.payload?.type !== 'image' || source?.type !== 'url') {
        throw new Error(`Univer resource ${handle} is not an image URL`)
      }
      const url = new URL(source.value)
      if (!RESOURCE_ORIGINS.has(url.origin) || !url.pathname.toLowerCase().endsWith('.svg')) {
        throw new Error(`Unsupported Univer resource source: ${url.href}`)
      }
      entries.push({ handle, registry, resource, url, destinationPath })
    }
  }
  return entries
}

async function fetchSvg(url, destination) {
  let lastError
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; capability-center-univer-resource-builder/1.0)',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(30_000),
      })
      if (response.status === 404) return undefined
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024 || !SVG_ROOT.test(text)) {
        throw new Error(`invalid SVG (${bytes.byteLength} bytes)`)
      }
      await copyExtracted(destination, bytes)
      return {
        url: url.href,
        bytes: bytes.byteLength,
        sha256: sha256(bytes),
      }
    } catch (error) {
      lastError = error
      if (attempt < 4) await new Promise(resolve => setTimeout(resolve, attempt * 500))
    }
  }
  throw new Error(`Cannot fetch Univer resource ${url.href}: ${String(lastError)}`, {
    cause: lastError,
  })
}

async function runPool(values, concurrency, operation) {
  let cursor = 0
  const workers = Array.from(
    { length: Math.min(concurrency, values.length) },
    async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= values.length) return
        await operation(values[index], index)
      }
    },
  )
  await Promise.all(workers)
}

function extractedSvg(files, path) {
  const bytes = files.get(path)
  if (bytes === undefined) throw new Error(`Vendored resource archive is missing ${path}`)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (!SVG_ROOT.test(text)) throw new Error(`Vendored resource is not SVG: ${path}`)
  return bytes
}

async function copyExtracted(destination, bytes) {
  await mkdir(dirname(destination), { recursive: true })
  await writeFile(destination, bytes)
}

export async function buildOfflineResources({
  manifest,
  manifestSha256,
  vendorRoot,
  destination,
  concurrency = 16,
}) {
  const sources = JSON.parse(await readFile(join(vendorRoot, 'sources.json'), 'utf8'))
  const entries = resourceEntries(manifest)
  const resourceRoot = join(destination, 'resources')
  const licenseRoot = join(destination, 'licenses')
  await mkdir(resourceRoot, { recursive: true })
  await mkdir(licenseRoot, { recursive: true })
  const archiveFiles = new Map()
  for (const key of ['tabler', 'openmoji']) {
    const source = sources[key]
    if (typeof source?.archive !== 'string' || typeof source.sha256 !== 'string') {
      throw new Error(`Missing vendored Univer resource source: ${key}`)
    }
    const bytes = await readFile(join(vendorRoot, source.archive))
    if (sha256(bytes) !== source.sha256) {
      throw new Error(`Vendored Univer resource archive hash mismatch: ${key}`)
    }
    archiveFiles.set(key, npmFiles(bytes))
  }

  const tabler = sources.tabler
  const openmoji = sources.openmoji
  const tablerLicense = archiveFiles.get('tabler').get('LICENSE')
  if (tablerLicense === undefined || sha256(tablerLicense) !== tabler.licenseSha256) {
    throw new Error('Vendored Tabler license hash mismatch')
  }
  const openmojiLicense = archiveFiles.get('openmoji').get('LICENSE.txt')
  if (openmojiLicense === undefined || sha256(openmojiLicense) !== openmoji.licenseSha256) {
    throw new Error('Vendored OpenMoji license hash mismatch')
  }
  const svglLicense = await readFile(join(vendorRoot, 'svgl', sources.svgl.licenseFile))
  if (sha256(svglLicense) !== sources.svgl.licenseSha256) {
    throw new Error('Vendored SVGL license hash mismatch')
  }
  const undrawLicense = await readFile(join(vendorRoot, 'undraw', sources.undraw.licenseFile))
  if (sha256(undrawLicense) !== sources.undraw.licenseSha256) {
    throw new Error('Vendored unDraw license hash mismatch')
  }

  const metadata = []
  const unavailable = []
  const groups = {
    tabler: entries.filter(entry => entry.registry.startsWith('example-tabler-')),
    openmoji: entries.filter(entry => entry.registry.startsWith('example-openmoji-')),
    svgl: entries.filter(entry => entry.registry === 'boards-local-svgl'),
    undraw: entries.filter(entry => entry.registry === 'example-undraw-illustrations'),
  }

  const completedTotal = entries.length
  let completedResources = 0
  const reportProgress = () => {
    completedResources += 1
    if (completedResources % 1000 === 0 || completedResources === completedTotal) {
      process.stdout.write(
        `Univer offline resources: ${completedResources}/${completedTotal} assets prepared\n`,
      )
    }
  }
  const reportResource = (metadataEntry) => {
    metadata.push(metadataEntry)
    reportProgress()
  }
  const reportUnavailable = (entry) => {
    unavailable.push(entry)
    reportProgress()
  }

  await runPool(
    groups.tabler,
    64,
    async ({ handle, registry, resource, url }) => {
      const match = TABLER_URL.exec(url.pathname)
      if (match === null) throw new Error(`Unexpected Tabler resource URL: ${url.href}`)
      const sourcePath = `icons/${match[1]}/${match[2]}`
      const archivePath = TABLER_ALIASES.get(sourcePath) ?? sourcePath
      if (!archiveFiles.get('tabler').has(archivePath)) {
        if (!EXPECTED_UNAVAILABLE_TABLER.has(handle)) {
          throw new Error(`Unexpected missing Tabler resource: ${handle}`)
        }
        reportUnavailable({
          handle,
          source: url.href,
          reason: 'Tabler 3.45.0 catalog entry has no file in the pinned package',
        })
        return
      }
      const bytes = extractedSvg(archiveFiles.get('tabler'), archivePath)
      await copyExtracted(join(resourceRoot, registry, `${resource.id}.svg`), bytes)
      reportResource({
        handle,
        registry,
        resourceId: resource.id,
        source: url.href,
        archive: tabler.archive,
        archivePath,
        ...(archivePath === sourcePath ? {} : { sourceArchivePath: sourcePath }),
        bytes: bytes.byteLength,
        sha256: sha256(bytes),
      })
    },
  )

  await runPool(
    groups.openmoji,
    64,
    async ({ handle, registry, resource, url }) => {
      const match = OPENMOJI_URL.exec(url.pathname)
      if (match === null) throw new Error(`Unexpected OpenMoji resource URL: ${url.href}`)
      const archivePath = `${match[1]}/svg/${match[2]}`
      const bytes = extractedSvg(archiveFiles.get('openmoji'), archivePath)
      await copyExtracted(join(resourceRoot, registry, `${resource.id}.svg`), bytes)
      reportResource({
        handle,
        registry,
        resourceId: resource.id,
        source: url.href,
        archive: openmoji.archive,
        archivePath,
        bytes: bytes.byteLength,
        sha256: sha256(bytes),
      })
    },
  )

  await runPool(
    groups.svgl,
    concurrency,
    async ({ handle, registry, resource, url }) => {
      const match = SVGL_URL.exec(url.pathname)
      if (
        match === null
        || (match[1] !== 'main' && match[1] !== sources.svgl.commit)
      ) {
        throw new Error(`Unpinned SVGL resource source: ${url.href}`)
      }
      const pinnedUrl = new URL(url.href)
      pinnedUrl.pathname = `/gh/pheralb/svgl@${sources.svgl.commit}/static/library/${match[2]}`
      const destinationPath = join(resourceRoot, registry, `${resource.id}.svg`)
      const downloaded = await fetchSvg(pinnedUrl, destinationPath)
      if (downloaded === undefined) {
        reportUnavailable({
          handle,
          source: pinnedUrl.href,
          reason: 'SVGL source URL returned HTTP 404',
        })
        return
      }
      reportResource({
        handle,
        registry,
        resourceId: resource.id,
        source: pinnedUrl.href,
        ...downloaded,
      })
    },
  )

  await runPool(
    groups.undraw,
    concurrency,
    async ({ handle, registry, resource, url }) => {
      const destinationPath = join(resourceRoot, registry, `${resource.id}.svg`)
      const downloaded = await fetchSvg(url, destinationPath)
      if (downloaded === undefined) {
        reportUnavailable({
          handle,
          source: url.href,
          reason: 'unDraw source URL returned HTTP 404',
        })
        return
      }
      reportResource({
        handle,
        registry,
        resourceId: resource.id,
        source: url.href,
        ...downloaded,
      })
    },
  )

  if (metadata.length + unavailable.length !== entries.length) {
    throw new Error(
      `Univer resource count mismatch: expected ${entries.length}, got `
      + `${metadata.length} available and ${unavailable.length} unavailable`,
    )
  }
  const unavailableHandles = new Set(unavailable.map(entry => entry.handle))
  for (const handle of EXPECTED_UNAVAILABLE_TABLER) {
    if (!unavailableHandles.has(handle)) {
      throw new Error(`Expected unavailable Tabler resource was unexpectedly provided: ${handle}`)
    }
  }
  metadata.sort((left, right) => left.handle.localeCompare(right.handle))
  for (const entry of metadata) {
    if (!entry.source.startsWith('https://')) {
      throw new Error(`Univer resource ${entry.handle} has no source URL`)
    }
  }
  const cacheManifest = structuredClone(manifest)
  for (const registration of cacheManifest.registrations) {
    registration.input.resources = registration.input.resources.filter(
      resource => !unavailableHandles.has(`${registration.input.registryId}/${resource.id}`),
    )
  }
  await writeFile(
    join(destination, 'manifest.json'),
    `${JSON.stringify(cacheManifest, null, 2)}\n`,
  )

  await copyExtracted(join(licenseRoot, 'tabler-LICENSE'), tablerLicense)
  await copyExtracted(join(licenseRoot, 'openmoji-LICENSE.txt'), openmojiLicense)
  await copyExtracted(join(licenseRoot, 'openmoji-ATTRIBUTION.md'), await readFile(join(vendorRoot, 'openmoji', 'README.md')))
  await copyExtracted(join(licenseRoot, 'svgl-LICENSE'), svglLicense)
  await copyExtracted(join(licenseRoot, 'svgl-NOTICE.txt'), await readFile(join(vendorRoot, 'svgl', 'README.zh-CN.txt')))
  await copyExtracted(join(licenseRoot, 'undraw-LICENSE.txt'), undrawLicense)

  const provenance = {
    formatVersion: 1,
    manifestSha256,
    resourceCount: metadata.length,
    catalogResourceCount: entries.length,
    unavailableResourceCount: unavailable.length,
    registries: Object.fromEntries(
      Object.entries(groups).map(([name, values]) => [
        name,
        new Set(values.map(entry => entry.registry)).size,
      ]),
    ),
    sources: {
      tabler: {
        package: tabler.package,
        version: tabler.version,
        archive: tabler.archive,
        archiveSha256: tabler.sha256,
        license: tabler.license,
        licenseSha256: tabler.licenseSha256,
      },
      openmoji: {
        package: openmoji.package,
        version: openmoji.version,
        archive: openmoji.archive,
        archiveSha256: openmoji.sha256,
        license: openmoji.license,
        licenseSha256: openmoji.licenseSha256,
      },
      svgl: {
        repository: 'https://github.com/pheralb/svgl',
        commit: sources.svgl.commit,
        license: sources.svgl.license,
        licenseSha256: sources.svgl.licenseSha256,
      },
      undraw: {
        source: sources.undraw.source,
        capturedSource: sources.undraw.capturedSource,
        capturedAt: sources.undraw.capturedAt,
        license: sources.undraw.license,
        licenseSha256: sources.undraw.licenseSha256,
        releaseNote: sources.undraw.releaseNote,
      },
    },
    resources: metadata.map(({ url: _url, destinationPath: _destinationPath, ...entry }) => ({
      ...entry,
      source: decodeXml(entry.source),
    })),
    unavailable: unavailable.sort((left, right) => left.handle.localeCompare(right.handle)),
  }
  await writeFile(
    join(destination, 'provenance.json'),
    `${JSON.stringify(provenance, null, 2)}\n`,
  )
  return provenance
}
