import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { gunzipSync } from 'node:zlib'
import {
  cp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pluginDescriptor, sha256 as hashBytes } from './packages/protocol/index.js'
import { normalizeServerUrl } from './apps/dsh-plugin/core/lib/manifest.js'
import { makeCapabilityZip, zipFiles } from './packages/capability-sdk/pack.js'

const root = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const fixtures = args.length === 1 && args[0] === '--fixtures'
const target = args.length === 0 ? 'center' : args[1]
const targets = ['center', 'auto-continue', 'offline-ocr', 'drawio', 'genui', 'office-enhancement']
if (!fixtures && args.length !== 0 && (args.length !== 2 || args[0] !== '--target' || !targets.includes(target))) {
  throw new Error('Usage: node build.mjs [--target ' + targets.join('|') + ' | --fixtures]')
}
const dist = fixtures ? join(root, 'dist') : join(root, 'dist-independent', target)
const packages = join(dist, 'packages')
const coreDirectory = join(dist, 'core')
const work = fixtures ? join(root, '.build', 'fixtures') : join(root, '.build-independent', target)
const python = process.env.CAPABILITY_CENTER_BUILD_PYTHON || 'python3'
const { version } = JSON.parse(await readFile(join(root, 'apps', 'dsh-plugin', 'core', 'manifest.json'), 'utf8'))
const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js')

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

async function makeZip(source, target) {
  run(python, ['-c', [
    'import pathlib, sys, zipfile',
    'source = pathlib.Path(sys.argv[1])',
    'target = pathlib.Path(sys.argv[2])',
    'target.unlink(missing_ok=True)',
    'with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:',
    '  for path in sorted(source.rglob("*"), key=lambda value: value.as_posix()):',
    '    if path.is_file():',
    '      info = zipfile.ZipInfo(path.relative_to(source).as_posix(), (1980, 1, 1, 0, 0, 0))',
    '      info.compress_type = zipfile.ZIP_DEFLATED',
    '      info.external_attr = (path.stat().st_mode & 0o777) << 16',
    '      archive.writestr(info, path.read_bytes())',
  ].join('\n'), source, target])
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

function tarFiles(bytes) {
  const archive = gunzipSync(bytes)
  const files = new Map()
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
    const bodyStart = offset + 512
    const bodyEnd = bodyStart + size
    if (bodyEnd > archive.byteLength) throw new Error(`Truncated tar entry ${path}`)
    if (type !== '0' && type !== '') throw new Error(`Unsupported tar entry type ${type} for ${path}`)
    files.set(path, archive.subarray(bodyStart, bodyEnd))
    offset = bodyStart + Math.ceil(size / 512) * 512
  }
  return files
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

await rm(work, { recursive: true, force: true })
await mkdir(work, { recursive: true })
await rm(dist, { recursive: true, force: true })
await mkdir(packages, { recursive: true })
await mkdir(coreDirectory, { recursive: true })
buildFrontends()

async function buildCenter() {
const coreBuild = join(work, 'core-build')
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
const coreZip = join(coreDirectory, `capability-center-core-${version}.zip`)
await makeZip(coreBuild, coreZip)

const bootstrapPack = join(work, 'bootstrap')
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
const packedBootstrap = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', packages], {
  cwd: bootstrapPack,
}))[0]
if (typeof packedBootstrap?.filename !== 'string') throw new Error('Bootstrap npm pack returned no filename')


return { coreZip, packedBootstrap }
}

async function buildAutoContinue() {
const autoContinueBuild = join(work, 'auto-continue-build')
await cp(
  join(root, 'capabilities', 'auto-continue'),
  autoContinueBuild,
  { recursive: true },
)
const autoContinueManifest = JSON.parse(await readFile(join(autoContinueBuild, 'package.json'), 'utf8'))
const packedAutoContinue = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', packages], {
  cwd: autoContinueBuild,
}))[0]
if (typeof packedAutoContinue?.filename !== 'string') {
  throw new Error('Auto-continue npm pack returned no filename')
}


return { autoContinueManifest, packedAutoContinue }
}

async function buildOcr() {
const ocrBuild = join(work, 'ocr-plugin-build')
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
const [packedOcr] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packages], {
  cwd: ocrBuild,
}))
if (typeof packedOcr?.filename !== 'string') throw new Error('OCR npm pack returned no filename')


return { ocrManifest, packedOcr }
}

async function buildDrawio() {
const drawioPluginBuild = join(work, 'drawio-plugin-build')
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
const packedDrawio = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', packages], {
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

async function buildGenui() {
const genuiProvenanceFile = 'dsh-genui-0.16.0-provenance.json'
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
const genuiBuild = join(work, 'genui-build')
const genuiRuntimeFiles = [
  'lib/index.js', 'lib/client.js',
  'lib/assets/echarts-core.js', 'lib/assets/echarts-full.js', 'lib/assets/icons.js',
  'lib/assets/maplibre.js', 'lib/assets/mermaid.js', 'lib/assets/standalone-runtime.js', 'lib/assets/three.js',
  'assets/genui-icon.svg', 'assets/genui-logo.svg', 'cordis.patch.yml', 'SKILL.md',
  'docs/copy-preview.md', 'docs/dsh-go.md', 'docs/gallery.md', 'docs/map.md',
  'README.md', 'README.zh-CN.md', 'ICON-NAMES.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
]
for (const file of genuiRuntimeFiles) {
  const bytes = genuiFiles.get(`package/${file}`)
  if (bytes === undefined) throw new Error(`GenUI archive is missing ${file}`)
  const target = join(genuiBuild, file)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, bytes)
}
const genuiManifest = {
  name: genuiUpstream.name,
  version: genuiUpstream.version,
  description: genuiUpstream.description,
  license: genuiUpstream.license,
  type: genuiUpstream.type,
  main: genuiUpstream.main,
  icon: genuiUpstream.icon,
  exports: {
    '.': './lib/index.js',
    './client': './lib/client.js',
    './package.json': './package.json',
    './icon': './assets/genui-icon.svg',
    './skill': './SKILL.md',
    './assets/standalone': './lib/assets/standalone-runtime.js',
    './assets/maplibre': './lib/assets/maplibre.js',
  },
  engines: { dsh: genuiUpstream.engines.dsh, node: genuiUpstream.engines.node },
  dsh: genuiUpstream.dsh,
  dshGo: genuiUpstream.dshGo,
  files: [...genuiRuntimeFiles, genuiProvenanceFile],
}
await writeFile(join(genuiBuild, genuiProvenanceFile), genuiProvenanceBytes)
await writeFile(join(genuiBuild, 'package.json'), JSON.stringify(genuiManifest, null, 2) + '\n')
const [packedGenui] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packages], {
  cwd: genuiBuild,
}))
if (typeof packedGenui?.filename !== 'string') throw new Error('GenUI npm pack returned no filename')


return { genuiManifest, packedGenui }
}

async function buildOffice() {
const officeSkillSource = join(root, 'capabilities', 'office-enhancement')
const officeSkillBuild = join(work, 'office-skill-build')
const officeSkillRoot = join(officeSkillBuild, 'office-enhancement-skill')
await mkdir(join(officeSkillRoot, 'scripts'), { recursive: true })
await mkdir(join(officeSkillRoot, 'licenses'), { recursive: true })
await mkdir(join(officeSkillRoot, 'provenance'), { recursive: true })
await cp(join(officeSkillSource, 'SKILL.md'), join(officeSkillRoot, 'SKILL.md'))
await cp(join(officeSkillSource, 'LICENSE'), join(officeSkillRoot, 'LICENSE'))
await cp(
  join(officeSkillSource, 'scripts', 'office_tools.py'),
  join(officeSkillRoot, 'scripts', 'office_tools.py'),
)
await cp(
  join(officeSkillSource, 'scripts', 'office_smoke.py'),
  join(officeSkillRoot, 'scripts', 'office_smoke.py'),
)
await cp(
  join(root, 'vendor', 'pypdf-LICENSE'),
  join(officeSkillRoot, 'licenses', 'pypdf-LICENSE.txt'),
)
await cp(
  join(root, 'vendor', 'pypdf-7.1.0-provenance.json'),
  join(officeSkillRoot, 'provenance', 'pypdf-7.1.0.json'),
)
const officeSkillZip = join(packages, 'office-enhancement-skill-1.0.0.zip')
await makeZip(officeSkillBuild, officeSkillZip)
await cp(
  join(root, 'vendor', 'pypdf-7.1.0-py3-none-any.whl'),
  join(packages, 'pypdf-7.1.0-py3-none-any.whl'),
)


return { officeSkillZip, officeSkillRoot, officeSkillBuild }
}

async function uploadZip(item, payloads){
  const files=new Map()
  for(const [key,path] of payloads){
    const bytes=await readFile(path),name='payload/'+basename(path)
    key.path=name;key.bytes=bytes.length;key.sha256=hashBytes(bytes);files.set(name,bytes)
  }
  const output=join(dist,item.id+'-'+item.version+'.upload.zip')
  await writeFile(output,makeCapabilityZip(item,files))
  console.log('管理台上传包：'+output)
}
if (!fixtures) {
  const builders = {'center':buildCenter,'auto-continue':buildAutoContinue,'offline-ocr':buildOcr,'drawio':buildDrawio,'genui':buildGenui,'office-enhancement':buildOffice}
  const result = await builders[target]()
  if(target==='center'){
    const item={id:'capability-center-core',type:'core',version,artifact:{}}
    await uploadZip(item,[[item.artifact,result.coreZip]])
  }else if(target==='office-enhancement'){
    const id='office-enhancement'
    const skillRoot=join(work,'upload-skill',id)
    await cp(result.officeSkillRoot,skillRoot,{recursive:true})
    let skill=await readFile(join(skillRoot,'SKILL.md'),'utf8')
    skill=skill.replace('name: office-enhancement-skill','name: office-enhancement')
      .replace('先调用 '+String.fromCharCode(96)+'load_workspace_dependencies'+String.fromCharCode(96)+' 获取 DSH 返回的 '+String.fromCharCode(96)+'python'+String.fromCharCode(96)+' 与 '+String.fromCharCode(96)+'pythonPackages'+String.fromCharCode(96)+'。所有 Python 命令都必须使用该解释器','本能力脚本必须使用技能末尾注明的独立 Python 解释器（下文 DSH_PYTHON 指该解释器）。调用 DSH 原生渲染、导出、重算时另按宿主说明获取运行时')
      .replace(/这里要求的是能力中心核心.*?按设计拒绝加载。/,'本能力的独立环境继承 DSH 内置 Office 库。')
    await writeFile(join(skillRoot,'SKILL.md'),skill)
    const zip=join(work,'skill.zip');await makeZip(join(work,'upload-skill'),zip)
    const wheelName='pypdf-7.1.0-py3-none-any.whl',wheel=await readFile(join(packages,wheelName))
    const wheelhouse=join(work,'wheelhouse.zip');await writeFile(wheelhouse,zipFiles(new Map([[wheelName,wheel]])))
    const asset={name:'wheelhouse',format:'zip'}
    const item={id,type:'skill',name:'Office 增强',version:'1.1.0',description:'PDF、Word、Excel、PPT 本地增强，复用 DSH 原生 Office 运行时。',compatibility:{dsh:'0.2.1-rc.2',python:'>=3.11.0 <3.13.0',os:['win32','darwin','linux'],arch:['x64','arm64']},artifact:{},runtime:{python:{inheritBuiltin:true,requirements:[{name:'pypdf',version:'7.1.0',hashes:[hashBytes(wheel)]}]},assets:[asset]},checks:[{type:'skill-discovery',name:id},{type:'python-import',module:'pypdf',version:'7.1.0'},{type:'python-import',module:'docx'},{type:'python-import',module:'openpyxl'},{type:'python-import',module:'pptx'},{type:'python-import',module:'pandas'}],usage:{steps:['安装并检查独立 Python 环境。','在对话中使用 office-enhancement 技能；原生 Office 导出、渲染与重算按宿主说明执行。'],inputs:'本地 PDF、DOCX、XLSX、PPTX',output:'新文件及操作摘要',example:'使用独立环境合并两个本地 PDF。'},trial:{prompt:'请使用 office-enhancement 技能，使用该技能标注的独立 Python 执行 scripts/office_smoke.py，并如实报告检查结果。'}}
    await uploadZip(item,[[item.artifact,zip],[asset,wheelhouse]])
  }else{
    const [manifest,packed]=Object.values(result)
    const overlay=target==='genui'?{id:'dsh-genui',title:'GenUI 交互式回复',description:'在 DSH 回复中展示交互式图表、表格和表单。',os:['win32','darwin'],arch:['x64','arm64']}:undefined
    const item={...pluginDescriptor(manifest,overlay),artifact:{}}
    await uploadZip(item,[[item.artifact,join(packages,packed.filename)]])
  }
  await rm(work,{recursive:true,force:true})
  process.exit(0)
}

await buildCenter()
const { autoContinueManifest, packedAutoContinue } = await buildAutoContinue()
const { ocrManifest, packedOcr } = await buildOcr()
const { drawioManifest, packedDrawio } = await buildDrawio()
const { genuiManifest, packedGenui } = await buildGenui()
const { officeSkillZip } = await buildOffice()

const artifacts = {
  autoContinue: await artifact(join(packages, packedAutoContinue.filename)),
  ocr: await artifact(join(packages, packedOcr.filename)),
  drawio: await artifact(join(packages, packedDrawio.filename)),
  genui: await artifact(join(packages, packedGenui.filename)),
  officeSkill: await artifact(officeSkillZip),
  pypdf: await artifact(join(packages, 'pypdf-7.1.0-py3-none-any.whl')),
}
for (const value of Object.values(artifacts)) value.path = value.path.slice(dist.length + 1).replaceAll('\\', '/')

const { fixtureCatalog } = await import('./tests/fixtures/catalog.mjs')
const catalog = fixtureCatalog({ artifacts, autoContinueManifest, ocrManifest, drawioManifest, genuiManifest })
await writeFile(join(dist, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n')
await rm(work, { recursive: true, force: true })
console.log('回归夹具：' + dist)
