import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pluginDescriptor, sha256 as hashBytes } from '../packages/protocol/index.js'
import { normalizeServerUrl } from '../packages/protocol/manifest.js'
import { makeCapabilityZip, zipFiles } from '../packages/publisher/pack.js'
import { ensureNpmRuntime, ensureTessdata, ensureWheel } from './deps-cache.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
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

async function discoverCapabilities() {
  const capRoot = join(root, 'capabilities')
  const entries = await readdir(capRoot, { withFileTypes: true })
  const discovered = new Map()
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(capRoot, entry.name)
    const metaPath = join(dir, 'capability.meta.json')
    const pkgPath = join(dir, 'package.json')
    if (existsSync(metaPath)) {
      const meta = JSON.parse(await readFile(metaPath, 'utf8'))
      discovered.set(entry.name, { kind: 'skill', dir, meta })
    } else if (existsSync(pkgPath)) {
      const depsPath = join(dir, 'runtime-deps.json')
      const runtimeDeps = existsSync(depsPath) ? JSON.parse(await readFile(depsPath, 'utf8')) : null
      discovered.set(entry.name, { kind: 'plugin', dir, runtimeDeps })
    }
  }
  return discovered
}

const capabilities = await discoverCapabilities()
const fixtures = positional.length === 1 && positional[0] === '--fixtures'
const targets = ['center', ...[...capabilities.keys()].sort()]
let requested = 'center'
let invalidArgs = false
if (!fixtures) {
  if (positional.length === 0) {
    requested = 'center'
  } else if (positional.length === 1) {
    requested = positional[0]
  } else if (positional.length === 2 && positional[0] === '--target') {
    requested = positional[1]
  } else {
    invalidArgs = true
  }
}
const buildAll = !fixtures && !invalidArgs && requested === 'all'
const target = requested

if (invalidArgs || (!fixtures && !buildAll && !targets.includes(target))) {
  throw new Error('Usage: node tools/build.mjs [' + [...targets, 'all'].join('|') + ' | --target <target> | --fixtures] [--out-dir <path>]')
}

const independentBase = outDirOverride ?? join(root, 'dist', 'capabilities')
const workBase = outDirOverride ? join(outDirOverride, '.build-work') : join(root, '.cache', 'build')
const { version } = JSON.parse(await readFile(join(root, 'apps', 'dsh-plugin', 'core', 'manifest.json'), 'utf8'))
const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js')

function targetPaths(name) {
  if (name === '__fixtures__') {
    const dist = outDirOverride ?? join(root, 'dist', 'fixtures')
    return {
      dist,
      packages: join(dist, 'packages'),
      coreDirectory: join(dist, 'core'),
      bootstrapDir: join(dist, 'packages'),
      work: join(root, '.cache', 'build', 'fixtures'),
    }
  }
  const dist = join(independentBase, name)
  const work = join(workBase, name)
  return {
    dist,
    packages: join(work, 'packages'),
    coreDirectory: join(work, 'core'),
    bootstrapDir: dist,
    work,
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
  const config = join(root, 'vite.config.mjs')
  run(process.execPath, [vite, 'build', '--config', config], {
    env: { ...process.env, VITE_TARGET: 'admin' },
  })
  run(process.execPath, [vite, 'build', '--config', config], {
    env: { ...process.env, VITE_TARGET: 'core' },
  })
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  })
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(' ')} failed\n${result.stdout || ''}\n${result.stderr || ''}`)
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

async function prepareTarget(ctx) {
  await rm(ctx.work, { recursive: true, force: true })
  await mkdir(ctx.work, { recursive: true })
  await rm(ctx.dist, { recursive: true, force: true })
  await mkdir(ctx.dist, { recursive: true })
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

async function copyProtocolSubset(files, destDir) {
  await mkdir(destDir, { recursive: true })
  for (const file of files) {
    await cp(join(root, 'packages', 'protocol', file), join(destDir, file))
  }
}

async function rewriteProtocolImports(dir, protocolDir) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'page' || entry.name === 'engine-seed') continue
      await rewriteProtocolImports(full, protocolDir)
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      const content = await readFile(full, 'utf8')
      let rel = relative(dirname(full), protocolDir).split('\\').join('/')
      if (!rel.startsWith('.')) rel = `./${rel}`
      const updated = content.replace(/(["'])(?:\.\.\/)+packages\/protocol\/([^'"]+)\1/gu, `$1${rel}/$2$1`)
      if (updated !== content) {
        await writeFile(full, updated, 'utf8')
      }
    }
  }
}

if (fixtures || buildAll || target === 'center') {
  buildFrontends()
}

async function buildCenter(ctx) {
  const coreBuild = join(ctx.work, 'core-build')
  const coreLibDir = join(coreBuild, 'engine', 'lib')
  const coreProtocolDir = join(coreLibDir, 'protocol')
  await mkdir(coreLibDir, { recursive: true })
  await mkdir(join(coreBuild, 'page'), { recursive: true })
  await cp(join(root, 'apps', 'dsh-plugin', 'core', 'manifest.json'), join(coreBuild, 'manifest.json'))
  await cp(join(root, 'apps', 'dsh-plugin', 'core', 'package.json'), join(coreBuild, 'package.json'))
  await cp(join(root, 'apps', 'dsh-plugin', 'core', 'index.js'), join(coreBuild, 'engine', 'index.js'))
  await cp(join(root, 'apps', 'dsh-plugin', 'core', 'service.js'), join(coreBuild, 'engine', 'service.js'))
  await cp(join(root, 'apps', 'dsh-plugin', 'core', 'lib'), coreLibDir, { recursive: true })
  await copyProtocolSubset(
    ['archive.js', 'graph.js', 'host-env.js', 'manifest.js', 'semver.js', 'signature.js'],
    coreProtocolDir,
  )
  await rewriteProtocolImports(join(coreBuild, 'engine'), coreProtocolDir)

  await cp(join(root, 'apps', 'dsh-plugin', 'core', 'page', 'index.html'), join(coreBuild, 'page', 'index.html'))
  await cp(join(root, 'apps', 'dsh-plugin', 'bootstrap', 'icon.svg'), join(coreBuild, 'page', 'icon.svg'))
  await cp(join(root, '.cache', 'vite', 'core-page', 'app.js'), join(coreBuild, 'page', 'app.js'))
  await cp(join(root, '.cache', 'vite', 'core-page', 'style.css'), join(coreBuild, 'page', 'styles.css'))
  const coreZip = join(ctx.coreDirectory, `dsh-cc-core-${version}.zip`)
  await makeZip(coreBuild, coreZip)

  const bootstrapPack = join(ctx.work, 'bootstrap')
  await cp(join(root, 'apps', 'dsh-plugin', 'bootstrap'), bootstrapPack, {
    recursive: true,
    filter: source => basename(source) !== 'node_modules',
  })
  const bootstrapProtocolDir = join(bootstrapPack, 'lib', 'protocol')
  await copyProtocolSubset(['archive.js', 'host-env.js', 'semver.js', 'signature.js'], bootstrapProtocolDir)
  await rewriteProtocolImports(bootstrapPack, bootstrapProtocolDir)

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
  const packedBootstrap = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', ctx.bootstrapDir], {
    cwd: bootstrapPack,
  }))[0]
  if (typeof packedBootstrap?.filename !== 'string') throw new Error('Bootstrap npm pack returned no filename')

  return { coreZip, packedBootstrap, bootstrapPath: join(ctx.bootstrapDir, packedBootstrap.filename) }
}

async function buildPluginCapability(ctx, entry) {
  const buildDir = join(ctx.work, `${basename(entry.dir)}-plugin-build`)
  await cp(entry.dir, buildDir, {
    recursive: true,
    filter: source => !['node_modules', 'runtime-deps.json'].includes(basename(source)),
  })
  const manifest = JSON.parse(await readFile(join(buildDir, 'package.json'), 'utf8'))
  // One identical, self-contained artifact for both local regression and admin uploads.
  manifest.bundleDependencies = Object.keys(manifest.dependencies ?? {})
  await writeFile(join(buildDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')

  if (entry.runtimeDeps) {
    const npmDeps = entry.runtimeDeps.dependencies ?? manifest.dependencies ?? {}
    if (Object.keys(npmDeps).length > 0) {
      const resolvedNpm = await ensureNpmRuntime(entry.runtimeDeps.cacheKey ?? `${manifest.name}-${manifest.version}`, npmDeps)
      await cp(resolvedNpm.nodeModulesDir, join(buildDir, 'node_modules'), { recursive: true })
    }
    const provenance = {
      dependencies: npmDeps,
    }
    if (entry.runtimeDeps.tessdata?.files?.length) {
      const tessDir = join(buildDir, 'tessdata')
      await mkdir(tessDir, { recursive: true })
      const models = {
        version: entry.runtimeDeps.tessdata.version,
        source: entry.runtimeDeps.tessdata.source,
      }
      for (const file of entry.runtimeDeps.tessdata.files) {
        const resolved = await ensureTessdata({
          version: entry.runtimeDeps.tessdata.version,
          filename: file.filename,
          url: file.url,
          sha256: file.sha256,
        })
        await writeFile(join(tessDir, file.filename), resolved.bytes)
        models[file.filename] = resolved.sha256
      }
      provenance.models = models
    }
    await writeFile(join(buildDir, 'runtime-provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`, 'utf8')
  }

  const [packed] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', ctx.packages], {
    cwd: buildDir,
  }))
  if (typeof packed?.filename !== 'string') throw new Error(`Plugin ${manifest.name} npm pack returned no filename`)

  return { manifest, packed }
}

async function buildSkillCapability(ctx, entry) {
  const { meta, dir } = entry
  const buildDir = join(ctx.work, `${meta.id}-skill-build`)
  const skillRoot = join(buildDir, meta.id)
  for (const rel of meta.files) {
    const dest = join(skillRoot, rel)
    await mkdir(dirname(dest), { recursive: true })
    await cp(join(dir, rel), dest)
  }

  let runtime
  let wheelhouseZip
  const wheels = meta.python?.wheels ?? []
  const resolvedWheels = []
  if (wheels.length > 0) {
    const wheelFiles = new Map()
    const requirements = []
    await mkdir(join(skillRoot, 'provenance'), { recursive: true })
    for (const wheel of wheels) {
      const resolved = await ensureWheel(wheel)
      resolvedWheels.push(resolved)
      wheelFiles.set(wheel.filename, resolved.bytes)
      requirements.push({
        name: wheel.name,
        version: wheel.version,
        hashes: [resolved.sha256],
      })
      await writeFile(
        join(skillRoot, 'provenance', `${wheel.name}-${wheel.version}.json`),
        `${JSON.stringify({
          distribution: wheel.name,
          version: wheel.version,
          filename: wheel.filename,
          source: wheel.url,
          sha256: resolved.sha256,
          bytes: resolved.bytes.byteLength,
          license: wheel.license,
        }, null, 2)}\n`,
        'utf8',
      )
    }
    wheelhouseZip = join(ctx.packages, `${meta.id}-${meta.version}-wheelhouse.zip`)
    await writeFile(wheelhouseZip, zipFiles(wheelFiles))
    runtime = {
      python: {
        inheritBuiltin: meta.python.inheritBuiltin === true,
        requirements,
      },
      assets: [{ name: 'wheelhouse', format: 'zip' }],
    }
  }

  const skillZip = join(ctx.packages, `${meta.id}-${meta.version}-skill.zip`)
  await makeZip(buildDir, skillZip)

  const item = {
    id: meta.id,
    type: 'skill',
    name: meta.name,
    version: meta.version,
    description: meta.description,
    ...(Array.isArray(meta.scenarios) && meta.scenarios.length > 0 ? { scenarios: meta.scenarios } : {}),
    compatibility: meta.compatibility,
    artifact: {},
    ...(runtime ? { runtime } : {}),
    dependencies: meta.dependencies ?? [],
    checks: meta.checks,
    usage: meta.usage,
    trial: meta.trial,
  }
  return { skillZip, wheelhouseZip, resolvedWheels, item }
}

async function uploadZip(ctx, item, payloads) {
  const files = new Map()
  for (const [key, path] of payloads) {
    const bytes = await readFile(path)
    const name = 'payload/' + basename(path)
    key.path = name
    key.bytes = bytes.length
    key.sha256 = hashBytes(bytes)
    files.set(name, bytes)
  }
  const output = join(ctx.dist, `${item.id}-${item.version}.upload.zip`)
  await writeFile(output, makeCapabilityZip(item, files))
  console.log('管理台上传包：' + output)
}

if (!fixtures) {
  async function buildOne(name) {
    const ctx = targetPaths(name)
    await prepareTarget(ctx)
    if (name === 'center') {
      const result = await buildCenter(ctx)
      console.log('引导插件包：' + result.bootstrapPath)
      const item = { id: 'dsh-cc-core', type: 'core', version, artifact: {} }
      await uploadZip(ctx, item, [[item.artifact, result.coreZip]])
    } else {
      const entry = capabilities.get(name)
      if (!entry) throw new Error(`未知构建目标：${name}`)
      if (entry.kind === 'skill') {
        const result = await buildSkillCapability(ctx, entry)
        const payloads = [[result.item.artifact, result.skillZip]]
        if (result.wheelhouseZip) {
          payloads.push([result.item.runtime.assets[0], result.wheelhouseZip])
        }
        await uploadZip(ctx, result.item, payloads)
      } else {
        const { manifest, packed } = await buildPluginCapability(ctx, entry)
        const item = { ...pluginDescriptor(manifest), artifact: {} }
        await uploadZip(ctx, item, [[item.artifact, join(ctx.packages, packed.filename)]])
      }
    }
    await rm(ctx.work, { recursive: true, force: true })
  }

  if (buildAll) {
    await runWithConcurrency(targets, 4, buildOne)
  } else {
    await buildOne(target)
  }
  process.exit(0)
}

const fixtureCtx = targetPaths('__fixtures__')
await prepareTarget(fixtureCtx)
const [
  ,
  { manifest: ocrManifest, packed: packedOcr },
  office,
] = await Promise.all([
  buildCenter(fixtureCtx),
  buildPluginCapability(fixtureCtx, capabilities.get('offline-ocr')),
  buildSkillCapability(fixtureCtx, capabilities.get('office-enhancement')),
])

const artifacts = {
  ocr: await artifact(join(fixtureCtx.packages, packedOcr.filename)),
  officeSkill: await artifact(office.skillZip),
  officeWheelhouse: await artifact(office.wheelhouseZip),
}
for (const value of Object.values(artifacts)) {
  value.path = value.path.slice(fixtureCtx.dist.length + 1).replaceAll('\\', '/')
}

const { fixtureCatalog } = await import('../tests/fixtures/catalog.mjs')
const catalog = fixtureCatalog({
  artifacts,
  ocrManifest,
  officeWheelSha256: office.resolvedWheels[0].sha256,
})
await writeFile(join(fixtureCtx.dist, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n')
await rm(fixtureCtx.work, { recursive: true, force: true })
console.log('回归夹具：' + fixtureCtx.dist)
