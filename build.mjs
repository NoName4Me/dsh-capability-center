import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { gunzipSync } from 'node:zlib'
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'
import { pluginDescriptor, sha256 as hashBytes } from './packages/protocol/index.js'
import { normalizeServerUrl } from './apps/dsh-plugin/core/lib/manifest.js'
import { makeCapabilityZip, zipFiles } from './packages/capability-sdk/pack.js'
import { buildOfflineResources } from './integrations/univer-office/offline-resources.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
let outDirOverride
const positional = []
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out-dir') {
    if (i + 1 >= args.length || !args[i + 1]) throw new Error('--out-dir requires a path')
    outDirOverride = args[i + 1]
    i += 1
  } else {
    positional.push(args[i])
  }
}
const fixtures = positional.length === 1 && positional[0] === '--fixtures'
const targets = [
  'center',
  'auto-continue',
  'offline-ocr',
  'drawio',
  'genui',
  'office-enhancement',
  'ofd-tools',
  'doc-search',
  'univer-office',
]
// 旧目录名 univer 曾用于同一能力；构建时统一归到 univer-office，避免新旧产物并存。
const aliases = { univer: 'univer-office' }
const requested = positional.length === 0 ? 'center' : positional[1]
const buildAll = !fixtures && requested === 'all'
const target = aliases[requested] ?? requested
if (!fixtures && !buildAll && positional.length > 0 && (positional.length !== 2 || positional[0] !== '--target' || !targets.includes(target))) {
  throw new Error('Usage: node build.mjs [--target ' + [...targets, 'all'].join('|') + ' | --fixtures] [--out-dir <path>]')
}
// --all 顺序构建时按 target 重定向，其余构建函数继续使用这些名字。
const independentBase = outDirOverride ?? join(root, 'dist-independent')
const workBase = outDirOverride ? join(outDirOverride, '.build-work') : join(root, '.build-independent')
const { version } = JSON.parse(await readFile(join(root, 'apps', 'dsh-plugin', 'core', 'manifest.json'), 'utf8'))
const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js')

function targetPaths(name) {
  if (name === '__fixtures__') {
    const dist = outDirOverride ?? join(root, 'dist')
    return {
      dist,
      packages: join(dist, 'packages'),
      coreDirectory: join(dist, 'core'),
      work: join(root, '.build', 'fixtures'),
    }
  }
  const dist = join(independentBase, name)
  return {
    dist,
    packages: join(dist, 'packages'),
    coreDirectory: join(dist, 'core'),
    work: join(workBase, name),
  }
}

async function configuredFeedbackEmail() {
  let value = String(process.env.CAPABILITY_CENTER_FEEDBACK_EMAIL ?? '').trim()
  if (value === '') {
    try {
      const env = await readFile(join(root, '.env'), 'utf8')
      for (const line of env.split(/\r?\n/u)) {
        const match = /^\s*CAPABILITY_CENTER_FEEDBACK_EMAIL\s*=\s*(.*)\s*$/u.exec(line)
        if (match === null) continue
        value = match[1].replace(/^(['"])(.*)\1$/u, '$2').trim()
        break
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  if (value === '') return undefined
  if (value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value)) {
    throw new Error('CAPABILITY_CENTER_FEEDBACK_EMAIL 不是有效邮箱地址。')
  }
  return value
}

function buildFrontends() {
  run(process.execPath, [vite, 'build', '--config', join(root, 'vite.admin.config.mjs')])
  run(process.execPath, [vite, 'build', '--config', join(root, 'vite.core.config.mjs')])
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed\n${result.stdout || ''}\n${result.stderr || ''}`)
  }
  return result.stdout
}

async function artifact(path) {
  const bytes = await readFile(path)
  return {
    path,
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

async function collectDirectoryFiles(sourceDir, base = sourceDir, out = new Map()) {
  const entries = await readdir(sourceDir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(sourceDir, entry.name)
    if (entry.isDirectory()) {
      await collectDirectoryFiles(full, base, out)
    } else if (entry.isFile()) {
      const rel = relative(base, full).split('\\').join('/')
      const [bytes, info] = await Promise.all([readFile(full), stat(full)])
      out.set(rel, { bytes, mode: info.mode & 0o777 })
    }
  }
  return out
}

async function makeZip(source, target) {
  const entries = await collectDirectoryFiles(source)
  const files = new Map()
  for (const [rel, item] of entries) {
    files.set(rel, item.bytes)
  }
  await rm(target, { force: true })
  await writeFile(target, zipFiles(files))
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

function tarFiles(bytes) {
  const archive = gunzipSync(bytes)
  const files = new Map()
  const names = new Set()
  let offset = 0
  while (offset + 512 <= archive.byteLength) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const field = (start, length) => header.subarray(start, start + length)
      .toString('utf8')
      .replace(/\0.*$/u, '')
    const name = field(0, 100)
    const prefix = field(345, 155)
    const path = prefix === '' ? name : `${prefix}/${name}`
    const sizeText = field(124, 12).trim()
    const size = sizeText === '' ? 0 : Number.parseInt(sizeText, 8)
    const type = field(156, 1) || '0'
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid tar entry size for ${path}`)
    const cleanPath = path.endsWith('/') ? path.slice(0, -1) : path
    if (
      cleanPath === ''
      || cleanPath.startsWith('/')
      || /^[a-zA-Z]:/u.test(cleanPath)
      || cleanPath.split('/').some(part => part === '' || part === '.' || part === '..')
    ) {
      throw new Error(`Unsafe tar archive path: ${path}`)
    }
    const normalized = cleanPath.toLowerCase()
    if (names.has(normalized)) throw new Error(`Duplicate tar archive path: ${path}`)
    names.add(normalized)
    const bodyStart = offset + 512
    const bodyEnd = bodyStart + size
    if (bodyEnd > archive.byteLength) throw new Error(`Truncated tar entry ${path}`)
    if (type === 'g' || type === 'x') {
      offset = bodyStart + Math.ceil(size / 512) * 512
      continue
    }
    if (type === '5') {
      offset = bodyStart + Math.ceil(size / 512) * 512
      continue
    }
    if (type !== '0' && type !== '') throw new Error(`Unsupported tar entry type ${type} for ${path}`)
    files.set(cleanPath, archive.subarray(bodyStart, bodyEnd))
    offset = bodyStart + Math.ceil(size / 512) * 512
  }
  return files
}

async function extractTarFiles(archivePath, prefix, target) {
  const files = tarFiles(await readFile(archivePath))
  let count = 0
  for (const [path, bytes] of files) {
    if (!path.startsWith(prefix)) {
      throw new Error(`Unexpected archive entry outside ${prefix}: ${path}`)
    }
    const relative = path.slice(prefix.length)
    if (relative === '') continue
    const output = join(target, ...relative.split('/'))
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, bytes, { flag: 'wx' })
    count += 1
  }
  if (count === 0) throw new Error(`Archive ${basename(archivePath)} contains no files under ${prefix}`)
  return count
}

async function extractDrawio(archivePath, target) {
  const provenance = JSON.parse(await readFile(
    join(root, 'vendor', 'next-ai-drawio-mcp-0.4.15-provenance.json'),
    'utf8',
  ))
  const actual = await sha256(archivePath)
  if (actual !== provenance.archiveSha256) {
    throw new Error(`draw.io vendor archive hash mismatch: ${actual}`)
  }
  const files = tarFiles(await readFile(archivePath))
  const prefix = `${provenance.vendoredPath}/`
  let count = 0
  for (const [path, bytes] of files) {
    if (!path.startsWith(prefix)) continue
    const relative = path.slice(prefix.length)
    if (relative === '' || relative.split('/').some(part => part === '' || part === '..')) {
      throw new Error(`Unsafe draw.io archive path: ${path}`)
    }
    const output = join(target, ...relative.split('/'))
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, bytes)
    count += 1
  }
  if (count === 0) throw new Error('draw.io archive contains no editor files')
  const version = (await readFile(join(target, '.version'), 'utf8')).trim()
  if (version !== provenance.drawioVersion) {
    throw new Error(`draw.io version mismatch: ${version}`)
  }
  await readFile(join(target, 'LICENSE'))
  return { count, provenance }
}

async function prepareTarget(ctx) {
  await rm(ctx.work, { recursive: true, force: true })
  await mkdir(ctx.work, { recursive: true })
  await rm(ctx.dist, { recursive: true, force: true })
  await mkdir(ctx.packages, { recursive: true })
  await mkdir(ctx.coreDirectory, { recursive: true })
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  async function runNext() {
    while (next < items.length) {
      const current = next++
      results[current] = await worker(items[current], current)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runNext))
  return results
}

if (fixtures || buildAll || target === 'center') {
  buildFrontends()
}

async function buildCenter(ctx) {
const coreBuild = join(ctx.work, 'core-build')
await mkdir(join(coreBuild, 'engine', 'lib'), { recursive: true })
await mkdir(join(coreBuild, 'page'), { recursive: true })
await cp(join(root, 'apps', 'dsh-plugin', 'core', 'manifest.json'), join(coreBuild, 'manifest.json'))
await cp(join(root, 'apps', 'dsh-plugin', 'core', 'package.json'), join(coreBuild, 'package.json'))
await cp(join(root, 'apps', 'dsh-plugin', 'core', 'index.js'), join(coreBuild, 'engine', 'index.js'))
await cp(join(root, 'apps', 'dsh-plugin', 'core', 'service.js'), join(coreBuild, 'engine', 'service.js'))
await cp(join(root, 'apps', 'dsh-plugin', 'core', 'lib'), join(coreBuild, 'engine', 'lib'), { recursive: true })
await cp(join(root, 'apps', 'dsh-plugin', 'core', 'page', 'index.html'), join(coreBuild, 'page', 'index.html'))
await cp(join(root, 'apps', 'dsh-plugin', 'bootstrap', 'icon.svg'), join(coreBuild, 'page', 'icon.svg'))
await cp(join(root, '.build', 'core-page', 'app.js'), join(coreBuild, 'page', 'app.js'))
await cp(join(root, '.build', 'core-page', 'style.css'), join(coreBuild, 'page', 'styles.css'))
const coreZip = join(ctx.coreDirectory, `dsh-cc-core-${version}.zip`)
await makeZip(coreBuild, coreZip)

const bootstrapPack = join(ctx.work, 'bootstrap')
await cp(join(root, 'apps', 'dsh-plugin', 'bootstrap'), bootstrapPack, { recursive: true })
await cp(coreBuild, join(bootstrapPack, 'engine-seed'), { recursive: true })
const feedbackEmail = await configuredFeedbackEmail()
if (feedbackEmail !== undefined) {
  await writeFile(
    join(bootstrapPack, 'feedback-config.json'),
    `${JSON.stringify({ feedbackEmail }, null, 2)}\n`,
    'utf8',
  )
}
const configuredCatalogUrl = process.env.CAPABILITY_CENTER_CATALOG_URL?.trim()
if (configuredCatalogUrl) {
  const catalogUrl = normalizeServerUrl(configuredCatalogUrl)
  await writeFile(join(bootstrapPack, 'catalog-config.json'), JSON.stringify({ catalogUrl }) + '\n')
}
const packedBootstrap = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', ctx.packages], {
  cwd: bootstrapPack,
}))[0]
if (typeof packedBootstrap?.filename !== 'string') throw new Error('Bootstrap npm pack returned no filename')


return { coreZip, packedBootstrap }
}

async function buildAutoContinue(ctx) {
const autoContinueBuild = join(ctx.work, 'auto-continue-build')
await cp(
  join(root, 'capabilities', 'auto-continue'),
  autoContinueBuild,
  { recursive: true },
)
const autoContinueManifest = JSON.parse(await readFile(join(autoContinueBuild, 'package.json'), 'utf8'))
const packedAutoContinue = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', ctx.packages], {
  cwd: autoContinueBuild,
}))[0]
if (typeof packedAutoContinue?.filename !== 'string') {
  throw new Error('Auto-continue npm pack returned no filename')
}


return { autoContinueManifest, packedAutoContinue }
}

async function buildOcr(ctx) {
const ocrBuild = join(ctx.work, 'ocr-plugin-build')
await cp(join(root, 'capabilities', 'offline-ocr'), ocrBuild, { recursive: true, filter: source => basename(source) !== 'node_modules' })
const ocrManifest = JSON.parse(await readFile(join(ocrBuild, 'package.json'), 'utf8'))
// One identical, self-contained artifact for both local regression and admin uploads.
ocrManifest.bundleDependencies = Object.keys(ocrManifest.dependencies)
await writeFile(join(ocrBuild, 'package.json'), JSON.stringify(ocrManifest, null, 2) + '\n')
const ocrProvenancePath = join(root, 'vendor', 'dsh-ocr-runtime-1.0.0-provenance.json')
const ocrProvenance = JSON.parse(await readFile(ocrProvenancePath, 'utf8'))
const ocrRuntime = await readFile(join(root, 'vendor', 'dsh-ocr-runtime-1.0.0.tgz'))
if (createHash('sha256').update(ocrRuntime).digest('hex') !== ocrProvenance.sha256) {
  throw new Error('OCR runtime hash mismatch')
}
for (const [path, bytes] of tarFiles(ocrRuntime)) {
  const parts = path.split('/')
  if (parts[0] !== 'package' || !['node_modules', 'tessdata'].includes(parts[1])) continue
  if (parts.some(part => !part || part === '.' || part === '..' || /[:\\]/u.test(part))) {
    throw new Error(`Invalid OCR runtime path: ${path}`)
  }
  const destination = join(ocrBuild, ...parts.slice(1))
  await mkdir(dirname(destination), { recursive: true })
  // Bundled OCR runtime is already prepared. Never execute upstream install hooks on the terminal.
  if (parts[1] === 'node_modules' && basename(destination) === 'package.json') {
    const dependency=JSON.parse(bytes.toString('utf8'))
    if (dependency.scripts) {
      for (const hook of ['preinstall','install','postinstall']) delete dependency.scripts[hook]
    }
    await writeFile(destination, JSON.stringify(dependency,null,2)+'\n')
  } else await writeFile(destination, bytes)
}
await cp(ocrProvenancePath, join(ocrBuild, 'runtime-provenance.json'))
const [packedOcr] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', ctx.packages], {
  cwd: ocrBuild,
}))
if (typeof packedOcr?.filename !== 'string') throw new Error('OCR npm pack returned no filename')


return { ocrManifest, packedOcr }
}

async function buildDrawio(ctx) {
const drawioPluginBuild = join(ctx.work, 'drawio-plugin-build')
await cp(
  join(root, 'capabilities', 'drawio'),
  drawioPluginBuild,
  { recursive: true },
)
const drawioManifest = JSON.parse(await readFile(join(drawioPluginBuild, 'package.json'), 'utf8'))
const drawioAssets = await extractDrawio(
  join(root, 'vendor', 'next-ai-drawio-mcp-0.4.15.tgz'),
  join(drawioPluginBuild, 'drawio'),
)
await cp(
  join(root, 'vendor', 'next-ai-drawio-mcp-0.4.15-provenance.json'),
  join(drawioPluginBuild, 'drawio-provenance.json'),
)
const packedDrawio = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', ctx.packages], {
  cwd: drawioPluginBuild,
}))[0]
if (typeof packedDrawio?.filename !== 'string') {
  throw new Error('draw.io plugin npm pack returned no filename')
}
if (drawioAssets.count < 2_000) {
  throw new Error(`draw.io editor extraction is incomplete: ${drawioAssets.count} files`)
}


return { drawioManifest, packedDrawio }
}

async function buildGenui(ctx) {
const genuiProvenanceFile = 'dsh-genui-0.16.0-provenance.json'
const GENUI_PACKAGE_NAME = 'dsh-cc-genui'
const GENUI_UPSTREAM_NAME = '@changfenhuang/dsh-genui'
const genuiProvenanceBytes = await readFile(join(root, 'vendor', genuiProvenanceFile))
const genuiProvenance = JSON.parse(genuiProvenanceBytes)
const genuiArchive = join(root, 'vendor', genuiProvenance.archive)
if (await sha256(genuiArchive) !== genuiProvenance.archiveSha256) {
  throw new Error('GenUI vendor archive hash mismatch')
}
const genuiFiles = tarFiles(await readFile(genuiArchive))
const genuiUpstream = JSON.parse(genuiFiles.get('package/package.json'))
if (genuiUpstream.name !== genuiProvenance.package || genuiUpstream.version !== genuiProvenance.version) {
  throw new Error('GenUI vendor package identity mismatch')
}
const genuiBuild = join(ctx.work, 'genui-build')
const genuiRuntimeFiles = [
  'lib/index.js', 'lib/client.js',
  'lib/assets/echarts-core.js', 'lib/assets/echarts-full.js', 'lib/assets/icons.js',
  'lib/assets/maplibre.js', 'lib/assets/mermaid.js', 'lib/assets/standalone-runtime.js', 'lib/assets/three.js',
  'assets/genui-icon.svg', 'assets/genui-logo.svg', 'cordis.patch.yml', 'SKILL.md',
  'docs/copy-preview.md', 'docs/dsh-go.md', 'docs/gallery.md', 'docs/map.md',
  'README.md', 'README.zh-CN.md', 'ICON-NAMES.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
]
for (const file of genuiRuntimeFiles) {
  let bytes = genuiFiles.get(`package/${file}`)
  if (bytes === undefined) throw new Error(`GenUI archive is missing ${file}`)
  if (['lib/index.js', 'lib/client.js', 'cordis.patch.yml'].includes(file)) {
    bytes = Buffer.from(bytes.toString('utf8').replaceAll(GENUI_UPSTREAM_NAME, GENUI_PACKAGE_NAME))
  }
  if (file === 'lib/index.js') {
    const code = bytes.toString('utf8')
    if (!code.includes('pathname.slice(40)')) {
      throw new Error('GenUI asset route offset changed upstream')
    }
    bytes = Buffer.from(code.replace('pathname.slice(40)', 'pathname.slice(ASSET_ROUTE_PATH.length)'))
  }
  if (file === 'cordis.patch.yml') {
    bytes = Buffer.from(bytes.toString('utf8').replace('    - id: genui', `    - id: ${GENUI_PACKAGE_NAME}`))
  }
  const target = join(genuiBuild, file)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, bytes)
}
const genuiManifest = {
  name: GENUI_PACKAGE_NAME,
  version: '1.0.2',
  description: genuiUpstream.description,
  license: genuiUpstream.license,
  type: genuiUpstream.type,
  main: genuiUpstream.main,
  icon: genuiUpstream.icon,
  exports: {
    '.': './lib/index.js',
    './client': './lib/client.js',
    './locale/*.json': './locale/*.json',
    './package.json': './package.json',
    './icon': './assets/genui-icon.svg',
    './skill': './SKILL.md',
    './assets/standalone': './lib/assets/standalone-runtime.js',
    './assets/maplibre': './lib/assets/maplibre.js',
  },
  engines: { dsh: genuiUpstream.engines.dsh, node: genuiUpstream.engines.node },
  dsh: genuiUpstream.dsh,
  dshGo: genuiUpstream.dshGo,
  files: [...genuiRuntimeFiles, 'locale/*.json', genuiProvenanceFile],
  capability: {
    id: 'genui',
    title: 'GenUI 交互式回复',
    description: '在 DSH 回复中展示交互式图表、表格和表单。',
    os: ['win32', 'darwin', 'linux'],
    arch: ['x64', 'arm64'],
  },
}
await mkdir(join(genuiBuild, 'locale'), { recursive: true })
await writeFile(
  join(genuiBuild, 'locale', 'zh.json'),
  JSON.stringify({
    meta: {
      title: 'GenUI 交互式回复',
      description: '在 DSH 回复中展示交互式图表、表格和表单。',
    },
  }, null, 2) + '\n',
)
await writeFile(
  join(genuiBuild, 'locale', 'en.json'),
  JSON.stringify({
    meta: {
      title: 'GenUI Interactive Replies',
      description: 'Render interactive charts, tables, and forms directly in DSH replies.',
    },
  }, null, 2) + '\n',
)
await writeFile(join(genuiBuild, genuiProvenanceFile), genuiProvenanceBytes)
await writeFile(join(genuiBuild, 'package.json'), JSON.stringify(genuiManifest, null, 2) + '\n')
const [packedGenui] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', ctx.packages], {
  cwd: genuiBuild,
}))
if (typeof packedGenui?.filename !== 'string') throw new Error('GenUI npm pack returned no filename')


return { genuiManifest, packedGenui }
}

async function buildUniver(ctx) {
  const distributionVersion = '1.0.3'
  const dshCompatibility = '>=0.2.1-rc.2 <0.2.3'
  const dshPeerCompatibility = '^0.2.0-rc.1 || ^0.2.1-rc.2 || ^0.2.2-rc.1'
  const UNIVER_PACKAGE_NAME = 'dsh-cc-univer-office'
  const provenancePath = join(root, 'vendor', 'dsh-univer-office-0.6.2-provenance.json')
  const provenance = JSON.parse(await readFile(provenancePath, 'utf8'))
  const sourceArchive = join(root, 'vendor', provenance.sourceArchive)
  const runtimeArchive = join(root, 'vendor', provenance.runtimeArchive)
  if (await sha256(sourceArchive) !== provenance.sourceSha256) {
    throw new Error('Univer source archive hash mismatch')
  }
  if (await sha256(runtimeArchive) !== provenance.runtimeSha256) {
    throw new Error('Univer runtime archive hash mismatch')
  }

  const sourceRoot = join(ctx.work, 'univer-source')
  const sourcePrefix = `dsh-univer-office-${provenance.version}/`
  await extractTarFiles(sourceArchive, sourcePrefix, sourceRoot)
  const runtimeRoot = join(ctx.work, 'univer-runtime')
  await extractTarFiles(runtimeArchive, 'package/', runtimeRoot)

  const sourceManifest = JSON.parse(await readFile(join(sourceRoot, 'package.json'), 'utf8'))
  const runtimeManifest = JSON.parse(await readFile(join(runtimeRoot, 'package.json'), 'utf8'))
  for (const manifest of [sourceManifest, runtimeManifest]) {
    if (manifest.name !== provenance.package || manifest.version !== provenance.version) {
      throw new Error('Univer package identity mismatch')
    }
  }

  await cp(
    join(root, 'integrations', 'univer-office', 'overlay', 'src', 'client'),
    join(sourceRoot, 'src', 'client'),
    { recursive: true, force: true },
  )
  const client = await esbuild({
    entryPoints: [join(sourceRoot, 'src', 'client', 'index.tsx')],
    absWorkingDir: sourceRoot,
    bundle: true,
    write: false,
    packages: 'bundle',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    platform: 'browser',
    target: 'es2022',
    format: 'cjs',
    legalComments: 'none',
    logLevel: 'silent',
  })
  const clientCode = client.outputFiles[0]?.text
  if (clientCode === undefined) throw new Error('Univer client build produced no JavaScript')
  const clientBundle = [
    'window.__ModuleLoader__.load({',
    '  id: "dsh-cc-univer-office",',
    '  factory: (require) => {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    ...clientCode.split('\n').map(line => line === '' ? '' : `    ${line}`),
    '    return module.exports;',
    '  }',
    '});',
    '',
  ].join('\n')
  await writeFile(join(runtimeRoot, 'lib', 'client.js'), clientBundle)

  await rm(join(runtimeRoot, 'docs'), { recursive: true, force: true })
  await rm(join(runtimeRoot, 'scripts'), { recursive: true, force: true })
  await rm(join(runtimeRoot, 'lib', 'telemetry-entry.js'), { force: true })
  const hostPath = join(runtimeRoot, 'lib', 'index.js')
  const originalHost = await readFile(hostPath, 'utf8')
  const resourceConstructor = `  constructor(cacheRoot, downloadTimeoutMs) {
    this.downloadTimeoutMs = downloadTimeoutMs;
    this.manifest = $3(
      require2.resolve("@univerjs-pro/cli-assets/manifest.json")
    );
    this.cache = new J4(cacheRoot);
  }`
  const offlineResourceConstructor = `  constructor(cacheRoot, downloadTimeoutMs) {
    this.downloadTimeoutMs = downloadTimeoutMs;
    this.manifest = $3(
      _0x395d44(_0x3a2a08(require2.resolve("@univerjs-pro/cli-assets/manifest.json")), "..", "..", "..", "offline-resources", "manifest.json")
    );
    this.cache = new J4(cacheRoot);
  }`
  const resourceRead = `      if (request.action === "read") {
        return result(await library.read({ handle: request.handle }));
      }`
  const offlineResourceRead = `      if (request.action === "read") {
        await this.prefillOfflineResource(request.handle, signal);
        return result(await library.read({ handle: request.handle }));
      }`
  const resourceExport = `      await assertWritableOutput(request.outputWorkspace, request.output);
      const exported = await library.export({`
  const offlineResourceExport = `      await assertWritableOutput(request.outputWorkspace, request.output);
      for (const handle of request.handles) {
        await this.prefillOfflineResource(handle, signal);
      }
      const exported = await library.export({`
  const resourceLibraryMethod = `  library(signal, scope) {`
  const offlineResourceMethod = `  async prefillOfflineResource(handle, signal) {
    signal?.throwIfAborted();
    let cached = await this.cache.read(handle);
    if (cached !== void 0 && V4(cached)) return;
    const { registryId, resourceId } = C8(handle);
    const source = _0x395d44(_0x3a2a08(require2.resolve("@univerjs-pro/cli-assets/manifest.json")), "..", "..", "..", "offline-resources", "resources", registryId, resourceId + ".svg");
    let svg;
    try {
      svg = await _0x327b2b(source, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") throw new UniverError("Bundled offline resource is missing.", "RESOURCE_OFFLINE_MISSING", { cause: error });
      throw error;
    }
    if (!V4(svg)) {
      throw new UniverError("Bundled offline resource is not valid SVG.", "RESOURCE_OFFLINE_INVALID");
    }
    await this.cache.write(handle, svg);
  }
  library(signal, scope) {`
  const svgValidator = String.raw`function V4(_0x3247af) {
  const _0x146d28 = _0x21b277;
  return /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[^]*?-->\s*)*<svg(?:\s|>)/iu[_0x146d28(351)](_0x3247af);
}`
  const offlineSvgValidator = String.raw`function V4(_0x3247af) {
  const _0x146d28 = _0x21b277;
  return /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[^]*?-->\s*)*(?:<!doctype\s+svg[^>]*>\s*)?(?:<!--[^]*?-->\s*)*<svg(?:\s|>)/iu[_0x146d28(351)](_0x3247af);
}`
  if (!originalHost.includes(resourceConstructor)) throw new Error('Univer host resource constructor patch anchor missing')
  if (!originalHost.includes(resourceRead)) throw new Error('Univer host resource read patch anchor missing')
  if (!originalHost.includes(resourceExport)) throw new Error('Univer host resource export patch anchor missing')
  if (!originalHost.includes(resourceLibraryMethod)) throw new Error('Univer host resource library patch anchor missing')
  if (!originalHost.includes(svgValidator)) throw new Error('Univer host SVG validator patch anchor missing')
  const offlineHost = originalHost
    .replace(resourceConstructor, offlineResourceConstructor)
    .replace(resourceRead, offlineResourceRead)
    .replace(resourceExport, offlineResourceExport)
    .replace(resourceLibraryMethod, offlineResourceMethod)
    .replace(svgValidator, offlineSvgValidator)
  for (const marker of [
    '_0x395d44(_0x3a2a08(require2.resolve("@univerjs-pro/cli-assets/manifest.json")), "..", "..", "..", "offline-resources", "manifest.json")',
    'await this.prefillOfflineResource(request.handle, signal);',
    'for (const handle of request.handles) {',
    'async prefillOfflineResource(handle, signal) {',
    '(?:<!doctype\\s+svg[^>]*>\\s*)?',
  ]) {
    if (!offlineHost.includes(marker)) throw new Error(`Univer host offline patch missing: ${marker}`)
  }
  await writeFile(hostPath, offlineHost)
  const renamedHost = (await readFile(hostPath, 'utf8')).replaceAll('dsh-univer-office', UNIVER_PACKAGE_NAME)
  await writeFile(hostPath, renamedHost)
  const patchPath = join(runtimeRoot, 'cordis.patch.yml')
  const patchText = await readFile(patchPath, 'utf8')
  await writeFile(
    patchPath,
    patchText
      .replaceAll('dsh-univer-office', UNIVER_PACKAGE_NAME)
      .replace('    - id: univer', `    - id: ${UNIVER_PACKAGE_NAME}`),
  )
  const resourceManifestPath = join(
    runtimeRoot,
    'node_modules',
    '@univerjs-pro',
    'cli-assets',
    'resource-manifest.json',
  )
  const resourceManifestBytes = await readFile(resourceManifestPath)
  const offlineResources = join(runtimeRoot, 'offline-resources')
  await buildOfflineResources({
    manifest: JSON.parse(resourceManifestBytes.toString('utf8')),
    manifestSha256: hashBytes(resourceManifestBytes),
    vendorRoot: join(root, 'integrations', 'univer-office', 'vendor'),
    destination: offlineResources,
  })
  const offlineProvenance = JSON.parse(
    await readFile(join(offlineResources, 'provenance.json'), 'utf8'),
  )
  if (
    offlineProvenance.catalogResourceCount !== 17_935
    || offlineProvenance.resourceCount !== 17_925
    || offlineProvenance.unavailableResourceCount !== 10
  ) {
    throw new Error(
      'Univer offline resource count mismatch: '
      + `${offlineProvenance.resourceCount} available, `
      + `${offlineProvenance.unavailableResourceCount} unavailable, `
      + `${offlineProvenance.catalogResourceCount} catalogued`,
    )
  }
  const buildInfoPath = join(runtimeRoot, 'lib', 'build-info.json')
  const buildInfo = JSON.parse(await readFile(buildInfoPath, 'utf8'))
  buildInfo.telemetryEndpoint = ''
  await writeFile(buildInfoPath, JSON.stringify(buildInfo, null, 2) + '\n')

  runtimeManifest.description =
    'Univer Office for DSH with a left document pane and the original conversation pane kept side by side.'
  runtimeManifest.name = UNIVER_PACKAGE_NAME
  runtimeManifest.version = distributionVersion
  runtimeManifest.engines = {
    ...runtimeManifest.engines,
    dsh: dshCompatibility,
  }
  // 上游 0.6.2 的 DSH peer 从 rc.3 开始；rc.2 已有本插件使用的宿主 API。
  for (const name of Object.keys(runtimeManifest.peerDependencies ?? {})) {
    if (name.startsWith('@deepseek-ai/dsh-')) {
      runtimeManifest.peerDependencies[name] = dshPeerCompatibility
    }
  }
  runtimeManifest.dsh.client.inject = [
    ...new Set([
      ...runtimeManifest.dsh.client.inject,
      '@deepseek-ai/dsh-client-ui-layout',
    ]),
  ]
  runtimeManifest.bundleDependencies = Object.keys(runtimeManifest.dependencies ?? {})
  if (runtimeManifest.scripts !== undefined) delete runtimeManifest.scripts.uninstall
  if (Object.keys(runtimeManifest.scripts ?? {}).length === 0) delete runtimeManifest.scripts
  runtimeManifest.exports = {
    ...(runtimeManifest.exports ?? {}),
    './locale/*.json': './locale/*.json',
  }
  runtimeManifest.files = [
    'lib',
    'skills',
    'artifacts',
    'offline-resources',
    'locale/*.json',
    'README.md',
    'README.zh-CN.md',
    'cordis.patch.yml',
    'LICENSE',
  ]
  await mkdir(join(runtimeRoot, 'locale'), { recursive: true })
  await writeFile(
    join(runtimeRoot, 'locale', 'zh.json'),
    JSON.stringify({
      meta: {
        title: 'Univer Office',
        description: '在原生会话左侧直接打开 Univer 文档，右侧保留原聊天和输入框；支持可拖动分栏、实时修改预览与审阅卡片。',
      },
    }, null, 2) + '\n',
  )
  await writeFile(
    join(runtimeRoot, 'locale', 'en.json'),
    JSON.stringify({
      meta: {
        title: 'Univer Office',
        description: 'Open Univer documents in a resizable left pane alongside the native DSH conversation with live preview and review cards.',
      },
    }, null, 2) + '\n',
  )
  runtimeManifest.capability = {
    id: 'univer-office',
    title: 'Univer Office',
    description:
      '在原生会话左侧直接打开 Univer 文档，右侧保留原聊天和输入框；支持可拖动分栏、实时修改预览与审阅卡片。',
    os: ['win32'],
    arch: ['x64'],
    category: 'office',
    usage: {
      steps: [
        '从文件树、对话审阅卡片或 Agent 修改事件打开 `.univer` 文件。',
        '左侧直接显示 Univer 文档，右侧继续使用原会话记录和输入框。',
        '拖动中间分隔条调整宽度，需要时点击“返回聊天”退出分栏。',
      ],
      inputs: 'DSH 会话工作区中的 `.univer` 文件，以及对该文件的模型修改请求。',
      output: '左侧持续更新的 Univer 文档、修改审阅与右侧同一会话的对话结果。',
      example: '在右侧要求模型修改左侧表格的公式和格式，确认后直接检查分栏中的结果。',
    },
    trial: {
      prompt:
        'Univer Office 是宿主插件。安装并刷新 DSH 后，新建一个 `.univer` 表格，确认左侧出现 Univer 文档且右侧仍是当前会话，再尝试拖动分栏。',
    },
  }
  await writeFile(
    join(runtimeRoot, 'package.json'),
    JSON.stringify(runtimeManifest, null, 2) + '\n',
  )

  const buildInfoCommit = JSON.parse(await readFile(buildInfoPath, 'utf8')).commit
  if (buildInfoCommit !== provenance.commit) throw new Error('Univer build info commit mismatch')
  await readFile(join(
    runtimeRoot,
    'node_modules',
    '@univerjs-pro',
    'exchange-node-binding-win32-x64-msvc',
    'univer-exchange-node.win32-x64-msvc.node',
  ))
  await readFile(join(
    runtimeRoot,
    'node_modules',
    '@univerjs-pro',
    'engine-formula-rust-binding-win32-x64-msvc',
    'univer-formula.win32-x64-msvc.node',
  ))
  const offlineManifest = JSON.parse(await readFile(join(offlineResources, 'manifest.json'), 'utf8'))
  const offlineHandles = new Set(
    offlineManifest.registrations.flatMap(registration => (
      registration.input.resources.map(resource => (
        `${registration.input.registryId}/${resource.id}`
      ))
    )),
  )
  for (const handle of offlineHandles) {
    const [registryId, resourceId] = handle.split('/')
    await readFile(join(offlineResources, 'resources', registryId, `${resourceId}.svg`))
  }
  if (offlineHandles.size !== offlineProvenance.resourceCount) {
    throw new Error('Univer offline manifest and resource file counts differ')
  }
  await cp(provenancePath, join(runtimeRoot, 'runtime-provenance.json'))
  const [packedUniver] = JSON.parse(run(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', ctx.packages],
    { cwd: runtimeRoot },
  ))
  if (typeof packedUniver?.filename !== 'string') {
    throw new Error('Univer npm pack returned no filename')
  }
  return { univerManifest: runtimeManifest, packedUniver }
}

const OFFICE_ID = 'office-enhancement'
const OFFICE_VERSION = '1.1.2'
const PYPDF_VERSION = '7.1.0'
const PYPDF_WHEEL = `pypdf-${PYPDF_VERSION}-py3-none-any.whl`

function officeCatalogItem(artifact, asset, wheelHash) {
  return {
    id: OFFICE_ID,
    type: 'skill',
    name: 'Office 增强',
    version: OFFICE_VERSION,
    description: '本地处理 PDF、Word、Excel、PowerPoint：PDF 合并加书签、水印、页码与文字提取，Word 版本比对、中文校对与模板填充，Excel 结构检查、按列拆分与对比；Windows 上可调用本机 Office/WPS 转换旧格式。',
    compatibility: {
      dsh: '>=0.2.1-rc.2 <0.2.3',
      python: '>=3.11.0 <3.13.0',
      os: ['win32', 'darwin', 'linux'],
      arch: ['x64', 'arm64'],
    },
    artifact,
    runtime: {
      python: {
        inheritBuiltin: true,
        requirements: [{ name: 'pypdf', version: PYPDF_VERSION, hashes: [wheelHash] }],
      },
      assets: [asset],
    },
    dependencies: [],
    checks: [
      { type: 'skill-discovery', name: OFFICE_ID },
      { type: 'python-import', module: 'pypdf', version: PYPDF_VERSION },
      { type: 'python-import', module: 'docx', version: '>=1.2.0' },
      { type: 'python-import', module: 'openpyxl', version: '>=3.1.5' },
      { type: 'python-import', module: 'pptx', version: '>=1.0.2' },
    ],
    usage: {
      steps: [
        '安装时创建隔离 Python 环境，只额外安装固定版本 pypdf。',
        '在对话中使用 office-enhancement 技能处理本地 PDF、Word、Excel 和 PowerPoint 文件。',
        'Windows 上需要域、公式或复杂排版保真时，安全探测并使用本机 Microsoft Office 或 WPS；不需要时继续使用 DSH 内置引擎。',
      ],
      inputs: '本地 PDF、Word、Excel、PowerPoint、WPS/老旧 Office 格式、UTF-8 JSON 占位数据和本地图片。',
      output: '新的本地文件及可复核的操作摘要。',
      example: '比对两版 Word 文档生成修订稿、按某一列把 Excel 拆成多个文件、合并 PDF 并加书签和页码，或在 Windows 上把 .doc/.xls 转成新格式。',
    },
    trial: {
      prompt: '请使用 office-enhancement 技能和技能末尾注入的 DSH_PYTHON，执行 scripts/office_smoke.py。\n本次试用只使用临时夹具，并如实报告版本与文件操作结果。',
    },
  }
}

async function buildOffice(ctx) {
  const officeSkillSource = join(root, 'capabilities', OFFICE_ID)
  const officeSkillBuild = join(ctx.work, 'office-skill-build')
  const officeSkillRoot = join(officeSkillBuild, OFFICE_ID)
  await mkdir(join(officeSkillRoot, 'scripts'), { recursive: true })
  await mkdir(join(officeSkillRoot, 'licenses'), { recursive: true })
  await mkdir(join(officeSkillRoot, 'provenance'), { recursive: true })
  await cp(join(officeSkillSource, 'SKILL.md'), join(officeSkillRoot, 'SKILL.md'))
  await cp(join(officeSkillSource, 'LICENSE'), join(officeSkillRoot, 'LICENSE'))
  for (const scriptFile of [
    'office_tools.py',
    'office_compare.py',
    'office_word.py',
    'office_excel.py',
    'office_pdf.py',
    'office_smoke.py',
    'office_native.py',
    'office_native.ps1',
  ]) {
    await cp(
      join(officeSkillSource, 'scripts', scriptFile),
      join(officeSkillRoot, 'scripts', scriptFile),
    )
  }
  await cp(
    join(root, 'vendor', 'pypdf-LICENSE'),
    join(officeSkillRoot, 'licenses', 'pypdf-LICENSE.txt'),
  )
  await cp(
    join(root, 'vendor', 'pypdf-7.1.0-provenance.json'),
    join(officeSkillRoot, 'provenance', 'pypdf-7.1.0.json'),
  )
  const officeSkillZip = join(ctx.packages, `${OFFICE_ID}-${OFFICE_VERSION}-skill.zip`)
  await makeZip(officeSkillBuild, officeSkillZip)
  const wheel = await readFile(join(root, 'vendor', PYPDF_WHEEL))
  const wheelhouse = join(ctx.packages, `${OFFICE_ID}-${OFFICE_VERSION}-wheelhouse.zip`)
  await writeFile(wheelhouse, zipFiles(new Map([[PYPDF_WHEEL, wheel]])))
  return { officeSkillZip, wheelhouse, wheel }
}

const OFD_ID = 'ofd-tools'
const OFD_VERSION = '1.0.2'

function ofdCatalogItem(artifact) {
  return {
    id: OFD_ID,
    type: 'skill',
    name: 'OFD 文档与发票',
    version: OFD_VERSION,
    description: '离线读取 OFD（GB/T 33190）版式文件：查看结构、提取正文与内嵌附件，识别 OFD 电子发票字段，并可把多张发票汇总为带重复发票号提示的 Excel 表。',
    compatibility: {
      dsh: '>=0.2.1-rc.2 <0.2.3',
      python: '>=3.11.0 <3.13.0',
      os: ['win32', 'darwin', 'linux'],
      arch: ['x64', 'arm64'],
    },
    artifact,
    dependencies: [],
    checks: [
      { type: 'skill-discovery', name: OFD_ID },
      { type: 'python-import', module: 'openpyxl', version: '>=3.1.5' },
    ],
    usage: {
      steps: [
        '纯 Python 技能，使用 DSH 随包 Python 与 openpyxl，不创建额外运行环境。',
        '在对话中使用 ofd-tools 技能读取单个 OFD 文件，或汇总一个文件夹内的多张 OFD 发票。',
      ],
      inputs: '本地 .ofd 文件，或包含多个 .ofd 文件的文件夹。',
      output: '正文文本、结构化发票 JSON、解包的附件，以及带重复发票号提示的 Excel 汇总表。',
      example: '提取一个 OFD 文件的正文，或把文件夹里的 OFD 发票汇总成 Excel。',
    },
    trial: {
      prompt: '请使用 ofd-tools 技能和 DSH 随包 Python，执行 scripts/ofd_smoke.py。\n本次试用只使用临时夹具，并如实报告解析与重复发票检测结果。',
    },
  }
}

async function buildOfd(ctx) {
  const sourceDir = join(root, 'capabilities', OFD_ID)
  const buildDir = join(ctx.work, 'ofd-skill-build')
  const skillRoot = join(buildDir, OFD_ID)
  await mkdir(join(skillRoot, 'scripts'), { recursive: true })
  await cp(join(sourceDir, 'SKILL.md'), join(skillRoot, 'SKILL.md'))
  await cp(join(sourceDir, 'LICENSE'), join(skillRoot, 'LICENSE'))
  for (const scriptFile of ['ofd_tools.py', 'ofd_smoke.py']) {
    await cp(join(sourceDir, 'scripts', scriptFile), join(skillRoot, 'scripts', scriptFile))
  }
  const skillZip = join(ctx.packages, `${OFD_ID}-${OFD_VERSION}-skill.zip`)
  await makeZip(buildDir, skillZip)
  return { skillZip }
}

const DOC_SEARCH_ID = 'doc-search'
const DOC_SEARCH_VERSION = '1.0.2'

function docSearchCatalogItem(artifact, asset, wheelHash) {
  return {
    id: DOC_SEARCH_ID,
    type: 'skill',
    name: '本地文档检索',
    version: DOC_SEARCH_VERSION,
    description: '为本地文件夹建立离线全文索引，跨 Word/Excel/PPT/PDF/OFD/EML/TXT 检索关键词并给出文件与页码/工作表位置；也可生成文件清单、解包 .eml 邮件附件。',
    compatibility: {
      dsh: '>=0.2.1-rc.2 <0.2.3',
      python: '>=3.11.0 <3.13.0',
      os: ['win32', 'darwin', 'linux'],
      arch: ['x64', 'arm64'],
    },
    artifact,
    runtime: {
      python: {
        inheritBuiltin: true,
        requirements: [{ name: 'pypdf', version: PYPDF_VERSION, hashes: [wheelHash] }],
      },
      assets: [asset],
    },
    dependencies: [],
    checks: [
      { type: 'skill-discovery', name: DOC_SEARCH_ID },
      { type: 'python-import', module: 'pypdf', version: PYPDF_VERSION },
      { type: 'python-import', module: 'docx', version: '>=1.2.0' },
      { type: 'python-import', module: 'openpyxl', version: '>=3.1.5' },
      { type: 'python-import', module: 'pptx', version: '>=1.0.2' },
    ],
    usage: {
      steps: [
        '安装时创建隔离 Python 环境，只额外安装固定版本 pypdf；全文检索使用 Python 标准库 sqlite3 的 FTS5。',
        '先用 inventory 盘点文件夹，再用 index 建立索引，用 query 检索。',
      ],
      inputs: '本地文件夹（DOCX/XLSX/PPTX/PDF/OFD/EML/TXT/CSV）和检索关键词。',
      output: 'Excel 文件清单（标注重复文件与疑似扫描件）、本地索引库，以及带文件位置的检索结果。',
      example: '为一个资料文件夹建立索引，找出所有提到某个关键词的文件和页码。',
    },
    trial: {
      prompt: '请使用 doc-search 技能和技能末尾注入的 DSH_PYTHON，执行 scripts/doc_search_smoke.py。\n本次试用只使用临时夹具，并如实报告建库与检索结果。',
    },
  }
}

async function buildDocSearch(ctx) {
  const sourceDir = join(root, 'capabilities', DOC_SEARCH_ID)
  const buildDir = join(ctx.work, 'doc-search-skill-build')
  const skillRoot = join(buildDir, DOC_SEARCH_ID)
  await mkdir(join(skillRoot, 'scripts'), { recursive: true })
  await mkdir(join(skillRoot, 'licenses'), { recursive: true })
  await mkdir(join(skillRoot, 'provenance'), { recursive: true })
  await cp(join(sourceDir, 'SKILL.md'), join(skillRoot, 'SKILL.md'))
  await cp(join(sourceDir, 'LICENSE'), join(skillRoot, 'LICENSE'))
  for (const scriptFile of ['doc_search.py', 'doc_search_smoke.py']) {
    await cp(join(sourceDir, 'scripts', scriptFile), join(skillRoot, 'scripts', scriptFile))
  }
  await cp(join(root, 'vendor', 'pypdf-LICENSE'), join(skillRoot, 'licenses', 'pypdf-LICENSE.txt'))
  await cp(join(root, 'vendor', 'pypdf-7.1.0-provenance.json'), join(skillRoot, 'provenance', 'pypdf-7.1.0.json'))
  const skillZip = join(ctx.packages, `${DOC_SEARCH_ID}-${DOC_SEARCH_VERSION}-skill.zip`)
  await makeZip(buildDir, skillZip)
  const wheel = await readFile(join(root, 'vendor', PYPDF_WHEEL))
  const wheelhouse = join(ctx.packages, `${DOC_SEARCH_ID}-${DOC_SEARCH_VERSION}-wheelhouse.zip`)
  await writeFile(wheelhouse, zipFiles(new Map([[PYPDF_WHEEL, wheel]])))
  return { skillZip, wheelhouse, wheel }
}

async function uploadZip(ctx, item, payloads){
  const files=new Map()
  for(const [key,path] of payloads){
    const bytes=await readFile(path),name='payload/'+basename(path)
    key.path=name;key.bytes=bytes.length;key.sha256=hashBytes(bytes);files.set(name,bytes)
  }
  const output=join(ctx.dist,item.id+'-'+item.version+'.upload.zip')
  await writeFile(output,makeCapabilityZip(item,files))
  console.log('管理台上传包：'+output)
}
if (!fixtures) {
  const builders = {
    'center': buildCenter,
    'auto-continue': buildAutoContinue,
    'offline-ocr': buildOcr,
    'drawio': buildDrawio,
    'genui': buildGenui,
    'office-enhancement': buildOffice,
    'ofd-tools': buildOfd,
    'doc-search': buildDocSearch,
    'univer-office': buildUniver,
  }
  async function buildOne(name){
    const ctx = targetPaths(name)
    await prepareTarget(ctx)
    const result = await builders[name](ctx)
    if(name==='center'){
      const item={id:'dsh-cc-core',type:'core',version,artifact:{}}
      await uploadZip(ctx,item,[[item.artifact,result.coreZip]])
    }else if(name==='office-enhancement'){
      const asset = { name: 'wheelhouse', format: 'zip' }
      const item = officeCatalogItem({}, asset, hashBytes(result.wheel))
      await uploadZip(ctx,item, [[item.artifact, result.officeSkillZip], [asset, result.wheelhouse]])
    }else if(name==='ofd-tools'){
      const item = ofdCatalogItem({})
      await uploadZip(ctx,item, [[item.artifact, result.skillZip]])
    }else if(name==='doc-search'){
      const asset = { name: 'wheelhouse', format: 'zip' }
      const item = docSearchCatalogItem({}, asset, hashBytes(result.wheel))
      await uploadZip(ctx,item, [[item.artifact, result.skillZip], [asset, result.wheelhouse]])
    }else{
      const [manifest,packed]=Object.values(result)
      const item={...pluginDescriptor(manifest),artifact:{}}
      await uploadZip(ctx,item,[[item.artifact,join(ctx.packages,packed.filename)]])
    }
    await rm(ctx.work,{recursive:true,force:true})
  }
  if(buildAll){
    await runWithConcurrency(targets, 4, buildOne)
  }else{
    await buildOne(target)
  }
  process.exit(0)
}

const fixtureCtx = targetPaths('__fixtures__')
await prepareTarget(fixtureCtx)
const [
  ,
  { autoContinueManifest, packedAutoContinue },
  { ocrManifest, packedOcr },
  { drawioManifest, packedDrawio },
  { genuiManifest, packedGenui },
  { univerManifest, packedUniver },
  office,
] = await Promise.all([
  buildCenter(fixtureCtx),
  buildAutoContinue(fixtureCtx),
  buildOcr(fixtureCtx),
  buildDrawio(fixtureCtx),
  buildGenui(fixtureCtx),
  buildUniver(fixtureCtx),
  buildOffice(fixtureCtx),
])

const artifacts = {
  autoContinue: await artifact(join(fixtureCtx.packages, packedAutoContinue.filename)),
  ocr: await artifact(join(fixtureCtx.packages, packedOcr.filename)),
  drawio: await artifact(join(fixtureCtx.packages, packedDrawio.filename)),
  genui: await artifact(join(fixtureCtx.packages, packedGenui.filename)),
  univer: await artifact(join(fixtureCtx.packages, packedUniver.filename)),
  officeSkill: await artifact(office.officeSkillZip),
  officeWheelhouse: await artifact(office.wheelhouse),
}
for (const value of Object.values(artifacts)) value.path = value.path.slice(fixtureCtx.dist.length + 1).replaceAll('\\', '/')

const { fixtureCatalog } = await import('./tests/fixtures/catalog.mjs')
const catalog = fixtureCatalog({
  artifacts,
  autoContinueManifest,
  ocrManifest,
  drawioManifest,
  genuiManifest,
  univerManifest,
  officeWheelSha256: hashBytes(office.wheel),
})
await writeFile(join(fixtureCtx.dist, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n')
await rm(fixtureCtx.work, { recursive: true, force: true })
console.log('回归夹具：' + fixtureCtx.dist)
