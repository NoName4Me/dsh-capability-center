import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { gzipSync } from 'node:zlib'
import test from 'node:test'
import { readCapabilityUpload, readNpmManifest, validateBundle } from '../packages/publisher/index.js'
import { readZip } from '../packages/protocol/archive.js'
import { zipFiles } from '../packages/publisher/pack.js'
import { importExternalCapability, packNpmTarballFromFiles, prepareExternalCapability } from '../tools/cli/import.js'
import { classifySource } from '../tools/cli/resolve-source.js'
import { runInteractiveImportWizard } from '../tools/cli/prompt.js'

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cc-import-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('classifySource distinguishes local paths, npm specs, GitHub URLs, and direct download URLs', () => {
  assert.equal(classifySource('./my-skill').kind, 'local')
  assert.equal(classifySource('/tmp/demo.zip').kind, 'local')
  assert.equal(classifySource('@dsh-market/weather@1.2.0').kind, 'npm')
  assert.equal(classifySource('npm:dsh-plugin-foo').value, 'dsh-plugin-foo')
  const ghTreeUrl = ['https:', '', 'github.com', 'org', 'skills', 'tree', 'main', 'skills', 'ppt'].join('/')
  const gh = classifySource(ghTreeUrl)
  assert.equal(gh.kind, 'github')
  assert.deepEqual(gh.github, { owner: 'org', repo: 'skills', ref: 'main', subpath: 'skills/ppt' })
  const directTgz = ['https:', '', 'registry.local', 'releases', 'plugin-1.0.0.tgz'].join('/')
  const ghReleaseZip = ['https:', '', 'github.com', 'org', 'repo', 'releases', 'download', 'v1.0.0', 'skill.zip'].join('/')
  assert.equal(classifySource(directTgz).kind, 'url')
  assert.equal(classifySource(ghReleaseZip).kind, 'url')
})

test('importExternalCapability converts an external skill directory and normalizes SKILL.md frontmatter', async () => {
  await withTempDir(async dir => {
    const skillDir = join(dir, 'My_External_Skill')
    await mkdir(join(skillDir, 'scripts'), { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), [
      '---',
      'name: "My External Skill"',
      'description: |',
      '  从外网下载的示例技能，',
      '  支持多行描述。',
      '---',
      '',
      '# Usage',
      'Run the script.',
    ].join('\n'))
    await writeFile(join(skillDir, 'scripts', 'helper.py'), 'print("hello")\n')

    const outZip = join(dir, 'out.upload.zip')
    const result = await importExternalCapability(skillDir, { out: outZip, version: '1.2.0' })
    assert.equal(result.kind, 'skill')
    assert.equal(result.id, 'my-external-skill')
    assert.equal(result.version, '1.2.0')
    assert.equal(result.outputPath, outZip)
    assert.ok(result.notes.some(n => n.includes('规范化')))

    const parsed = readCapabilityUpload(await readFile(outZip))
    assert.equal(parsed.item.id, 'my-external-skill')
    assert.equal(parsed.item.type, 'skill')
    assert.equal(parsed.item.version, '1.2.0')
    assert.equal(parsed.item.checks[0].type, 'skill-discovery')

    const innerFiles = readZip(parsed.body)
    assert.ok(innerFiles.has('my-external-skill/SKILL.md'))
    assert.ok(innerFiles.has('my-external-skill/scripts/helper.py'))
    const rewritten = innerFiles.get('my-external-skill/SKILL.md').toString('utf8')
    assert.match(rewritten, /^name: my-external-skill$/m)
    assert.match(rewritten, /^description: 从外网下载的示例技能， 支持多行描述。$/m)
  })
})

test('importExternalCapability converts a wrapped external skill .zip while stripping __MACOSX noise', async () => {
  await withTempDir(async dir => {
    const rawZip = zipFiles(new Map([
      ['repo-main/SKILL.md', Buffer.from('# Quick Formatter\n\n自动格式化会议纪要与行动项。\n')],
      ['repo-main/templates/note.md', Buffer.from('# Template\n')],
      ['__MACOSX/repo-main/._SKILL.md', Buffer.from('junk')],
    ]))
    const zipPath = join(dir, 'meeting-notes.zip')
    await writeFile(zipPath, rawZip)

    const outZip = join(dir, 'meeting-notes.upload.zip')
    const result = await importExternalCapability(zipPath, { out: outZip, id: 'meeting-notes', name: '会议纪要整理' })
    assert.equal(result.kind, 'skill')
    assert.equal(result.id, 'meeting-notes')
    assert.equal(result.name, '会议纪要整理')

    const parsed = readCapabilityUpload(await readFile(outZip))
    assert.equal(parsed.item.description, '自动格式化会议纪要与行动项。')
    const innerFiles = readZip(parsed.body)
    assert.ok(innerFiles.has('meeting-notes/SKILL.md'))
    assert.ok(innerFiles.has('meeting-notes/templates/note.md'))
    assert.equal([...innerFiles.keys()].some(k => k.includes('__MACOSX')), false)
  })
})

test('importExternalCapability downloads and converts skill .zip and plugin .tgz from HTTP URLs', async () => {
  await withTempDir(async dir => {
    const skillZip = zipFiles(new Map([
      ['remote-skill/SKILL.md', Buffer.from('---\nname: remote-skill\ndescription: 远程下载的技能\n---\n\n# Remote\n')],
    ]))
    const pluginTgz = packNpmTarballFromFiles(new Map([
      ['package.json', Buffer.from(JSON.stringify({
        name: 'remote-plugin',
        version: '0.4.0',
        type: 'module',
        description: '远程下载的插件',
        engines: { dsh: '>=0.2.1-rc.2 <1.0.0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        bundleDependencies: [],
      }))],
      ['cordis.patch.yml', Buffer.from('plugins:\n  ./index.js:\n    enabled: true\n')],
      ['index.js', Buffer.from('export const name = "remote-plugin"\nexport function apply() {}\n')],
    ]))

    const server = createServer((req, res) => {
      if (req.url === '/skill.zip') {
        res.writeHead(200, { 'content-type': 'application/zip' })
        res.end(skillZip)
      } else if (req.url === '/plugin.tgz') {
        res.writeHead(200, { 'content-type': 'application/gzip' })
        res.end(pluginTgz)
      } else {
        res.writeHead(404).end('not found')
      }
    })
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
    const { port } = server.address()
    try {
      const skillOut = join(dir, 'remote-skill.upload.zip')
      const skillRes = await importExternalCapability(`http://127.0.0.1:${port}/skill.zip`, { out: skillOut })
      assert.equal(skillRes.kind, 'skill')
      assert.equal(skillRes.id, 'remote-skill')
      assert.equal(readCapabilityUpload(await readFile(skillOut)).item.id, 'remote-skill')

      const pluginOut = join(dir, 'remote-plugin.upload.zip')
      const pluginRes = await importExternalCapability(`http://127.0.0.1:${port}/plugin.tgz`, { out: pluginOut })
      assert.equal(pluginRes.kind, 'plugin')
      assert.equal(pluginRes.id, 'remote-plugin')
      assert.equal(readCapabilityUpload(await readFile(pluginOut)).item.install.packageName, 'remote-plugin')
    } finally {
      server.close()
    }
  })
})

test('runInteractiveImportWizard preserves upstream id/version by default, shows manifest check, and prompts only for missing fields', async () => {
  await withTempDir(async dir => {
    const skillDir = join(dir, 'wizard-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: wizard-skill\nversion: 1.4.0\ndescription: 默认简介\n---\n')

    const outZip = join(dir, 'wizard-skill-1.4.0.upload.zip')
    const input = new PassThrough()
    const output = new PassThrough()
    const logs = []
    let printed = ''
    let answerIdx = 0

    // Upstream id (wizard-skill) and version (1.4.0) are valid, so wizard preserves them without prompting!
    // Wizard asks: 1. source, 2. name, 3. description, 4. dshRange, 5. changelog, 6. out, 7. confirm checklist
    const answers = [
      skillDir,
      '交互式向导技能',
      '通过交互式提问生成的简介',
      '',
      '首次交互导入',
      outZip,
      'y',
    ]
    output.on('data', chunk => {
      const text = chunk.toString('utf8')
      printed += text
      if (text.includes(': ') && answerIdx < answers.length) {
        const nextLine = answers[answerIdx++]
        queueMicrotask(() => input.write(`${nextLine}\n`))
      }
    })

    const result = await runInteractiveImportWizard(
      null,
      {},
      { prepareExternalCapability },
      { input, output, log: line => logs.push(line) },
    )

    assert.equal(result.id, 'wizard-skill')
    assert.equal(result.name, '交互式向导技能')
    assert.equal(result.version, '1.4.0')
    assert.equal(result.item.changelog, '首次交互导入')
    assert.equal(printed.includes('能力 ID'), false)
    assert.equal(printed.includes('版本号'), false)
    assert.ok(logs.some(line => line.includes('即将生效的能力清单 Check')))

    const parsed = readCapabilityUpload(await readFile(outZip))
    assert.equal(parsed.item.id, 'wizard-skill')
    assert.equal(parsed.item.version, '1.4.0')
  })
})

test('createImportUiServer inspects uploaded skill .zip and local plugin dir and builds downloadable .upload.zip', async () => {
  const { createImportUiServer } = await import('../tools/cli/import-ui.js')
  await withTempDir(async dir => {
    const ui = await createImportUiServer({ port: 0 })
    try {
      const htmlRes = await fetch(`${ui.url}/`)
      assert.equal(htmlRes.status, 200)
      const html = await htmlRes.text()
      assert.match(html, /外部能力导入工作台/)

      // 1. Upload skill .zip via /api/inspect-file -> /api/build
      const rawSkillZip = zipFiles(new Map([
        ['demo-skill/SKILL.md', Buffer.from('---\nname: demo-skill\nversion: 0.9.0\ndescription: 本地工作台测试技能\n---\n\n# Demo\n')],
      ]))
      const inspectRes = await fetch(`${ui.url}/api/inspect-file`, {
        method: 'POST',
        headers: { 'x-file-name': encodeURIComponent('demo-skill.zip') },
        body: rawSkillZip,
      })
      assert.equal(inspectRes.status, 200)
      const inspected = await inspectRes.json()
      assert.equal(inspected.defaults.kind, 'skill')
      assert.equal(inspected.defaults.id, 'demo-skill')
      assert.equal(inspected.defaults.version, '0.9.0')
      assert.equal(inspected.defaults.idValid, true)
      assert.equal(inspected.defaults.hasUpstreamVersion, true)

      const buildRes = await fetch(`${ui.url}/api/build`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: inspected.sessionId,
          id: inspected.defaults.id,
          version: inspected.defaults.version,
          name: '工作台技能',
          description: inspected.defaults.description,
          dshRange: inspected.defaults.dshRange,
        }),
      })
      assert.equal(buildRes.status, 200)
      assert.equal(buildRes.headers.get('x-capability-id'), 'demo-skill')
      assert.equal(buildRes.headers.get('x-capability-version'), '0.9.0')
      const zipBuf = Buffer.from(await buildRes.arrayBuffer())
      const parsed = readCapabilityUpload(zipBuf)
      assert.equal(parsed.item.id, 'demo-skill')
      assert.equal(parsed.item.name, '工作台技能')

      // 2. Inspect plugin dir via /api/inspect-source -> /api/build
      const pluginDir = join(dir, 'ui-plugin')
      await mkdir(pluginDir, { recursive: true })
      await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
        name: '@ext/ui-tool',
        version: '1.1.0',
        type: 'module',
        description: '工作台测试插件',
        engines: { dsh: '>=0.2.1-rc.2 <1.0.0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        bundleDependencies: [],
      }))
      await writeFile(join(pluginDir, 'cordis.patch.yml'), 'plugins:\n  ./index.js:\n    enabled: true\n')
      await writeFile(join(pluginDir, 'index.js'), 'export function apply() {}\n')

      const pInspect = await fetch(`${ui.url}/api/inspect-source`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: pluginDir }),
      })
      assert.equal(pInspect.status, 200)
      const pData = await pInspect.json()
      assert.equal(pData.defaults.kind, 'plugin')
      assert.equal(pData.defaults.id, 'ui-tool')
      assert.equal(pData.defaults.packageName, '@ext/ui-tool')

      const pBuild = await fetch(`${ui.url}/api/build`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: pData.sessionId,
          id: pData.defaults.id,
          version: pData.defaults.version,
          name: '工作台 MCP 插件',
          description: pData.defaults.description,
          dshRange: pData.defaults.dshRange,
          category: 'mcp',
        }),
      })
      assert.equal(pBuild.status, 200)
      const pParsed = readCapabilityUpload(Buffer.from(await pBuild.arrayBuffer()))
      assert.equal(pParsed.item.id, 'ui-tool')
      assert.equal(pParsed.item.category, 'mcp')
    } finally {
      await ui.close()
    }
  })
})

test('importExternalCapability reads localized meta.title and meta.description from plugin locale/zh.json', async () => {
  await withTempDir(async dir => {
    const tgzBytes = packNpmTarballFromFiles(new Map([
      ['package.json', Buffer.from(JSON.stringify({
        name: '@jonge/dsh-sidechat',
        version: '0.2.0',
        type: 'module',
        description: 'Side Chat English description',
        engines: { dsh: '>=0.2.1-rc.2 <0.3.1-0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        peerDependencies: {
          '@deepseek-ai/dsh-client-ui-chat': '>=0.2.1-rc.2 <0.3.1-0',
          react: '^18.2.0',
          'react-dom': '^18.2.0',
        },
        bundleDependencies: [],
      }))],
      ['cordis.patch.yml', Buffer.from('plugins:\n  ./index.js:\n    enabled: true\n')],
      ['index.js', Buffer.from('export function apply() {}\n')],
      ['locale/zh.json', Buffer.from(JSON.stringify({
        meta: {
          title: '旁敲侧击',
          description: '在主对话的原文旁开启独立的侧边聊。',
        },
      }))],
    ]))
    const tgzPath = join(dir, 'dsh-sidechat-0.2.0.tgz')
    await writeFile(tgzPath, tgzBytes)

    const prepared = await prepareExternalCapability(tgzPath)
    try {
      assert.equal(prepared.defaults.id, 'dsh-sidechat')
      assert.equal(prepared.defaults.name, '旁敲侧击')
      assert.equal(prepared.defaults.description, '在主对话的原文旁开启独立的侧边聊。')
      const outZip = join(dir, 'dsh-sidechat-0.2.0.upload.zip')
      const result = await prepared.finalize({ out: outZip })
      assert.equal(result.name, '旁敲侧击')
      const parsed = readCapabilityUpload(await readFile(outZip))
      assert.equal(parsed.item.name, '旁敲侧击')
      assert.equal(parsed.item.description, '在主对话的原文旁开启独立的侧边聊。')
    } finally {
      await prepared.cleanup()
    }
  })
})

test('importExternalCapability packs an external plugin directory with bundled dependencies into a valid .upload.zip', async () => {
  await withTempDir(async dir => {
    const pluginDir = join(dir, 'ext-plugin')
    await mkdir(join(pluginDir, 'node_modules', 'tiny-helper'), { recursive: true })
    await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
      name: '@community/ext-weather',
      version: '0.3.1',
      type: 'module',
      description: '外部社区天气查询插件',
      dependencies: { 'tiny-helper': '1.0.0' },
    }, null, 2))
    await writeFile(join(pluginDir, 'cordis.patch.yml'), 'plugins:\n  ./index.js:\n    enabled: true\n')
    await writeFile(join(pluginDir, 'index.js'), 'export const name = "ext-weather"\nexport function apply() {}\n')
    await writeFile(join(pluginDir, 'node_modules', 'tiny-helper', 'package.json'), JSON.stringify({
      name: 'tiny-helper',
      version: '1.0.0',
    }))
    await writeFile(join(pluginDir, 'node_modules', 'tiny-helper', 'index.js'), 'export default 42\n')

    const outZip = join(dir, 'ext-weather.upload.zip')
    const result = await importExternalCapability(pluginDir, { out: outZip, category: 'mcp' })
    assert.equal(result.kind, 'plugin')
    assert.equal(result.id, 'ext-weather')
    assert.equal(result.version, '0.3.1')
    assert.equal(result.item.category, 'mcp')

    const parsed = readCapabilityUpload(await readFile(outZip))
    assert.equal(parsed.item.install.packageName, '@community/ext-weather')
    assert.equal(parsed.item.checks[0].type, 'plugin-bundle')
  })
})

test('importExternalCapability rejects plugins missing bundled deps, reserved official prefix, and multi-skill directories', async () => {
  await withTempDir(async dir => {
    const brokenDir = join(dir, 'broken-plugin')
    await mkdir(brokenDir, { recursive: true })
    await writeFile(join(brokenDir, 'package.json'), JSON.stringify({
      name: 'broken-plugin',
      version: '0.1.0',
      description: '缺少 node_modules 依赖的插件',
      engines: { dsh: '>=0.2.1-rc.2 <1.0.0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      dependencies: { 'missing-dep': '^1.0.0' },
    }))
    await writeFile(join(brokenDir, 'cordis.patch.yml'), 'plugins:\n  ./plugin.js:\n    enabled: true\n')
    await writeFile(join(brokenDir, 'plugin.js'), 'export function apply() {}\n')

    await assert.rejects(
      () => importExternalCapability(brokenDir, { out: join(dir, 'broken.upload.zip') }),
      /缺少 npm 传递依赖：missing-dep/,
    )

    const multiDir = join(dir, 'skills-repo')
    await mkdir(join(multiDir, 'skill-a'), { recursive: true })
    await mkdir(join(multiDir, 'skill-b'), { recursive: true })
    await writeFile(join(multiDir, 'skill-a', 'SKILL.md'), '---\nname: skill-a\ndescription: A\n---\n')
    await writeFile(join(multiDir, 'skill-b', 'SKILL.md'), '---\nname: skill-b\ndescription: B\n---\n')

    await assert.rejects(
      () => importExternalCapability(multiDir, { dryRun: true }),
      /检测到多个技能目录/,
    )

    await assert.rejects(
      () => importExternalCapability(join(multiDir, 'skill-a'), { id: 'dsh-cc-reserved', dryRun: true }),
      /保留前缀 dsh-cc-/,
    )
  })
})

function tarBlock(name, size, type = '0') {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('14600000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (let i = 0; i < 512; i += 1) checksum += header[i]
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function paxRecord(key, value) {
  const suffix = ` ${key}=${value}\n`
  let len = Buffer.byteLength(suffix, 'utf8') + 1
  while (true) {
    const rec = `${len}${suffix}`
    const actual = Buffer.byteLength(rec, 'utf8')
    if (actual === len) return Buffer.from(rec, 'utf8')
    len = actual
  }
}

function buildCustomTarGz(entries) {
  const chunks = []
  for (const entry of entries) {
    const body = Buffer.isBuffer(entry.body) ? entry.body : Buffer.from(entry.body ?? '', 'utf8')
    chunks.push(tarBlock(entry.name, body.length, entry.type ?? '0'))
    chunks.push(body)
    const rem = body.length % 512
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

test('importExternalCapability imports skill .tar.gz / npm-packaged skill with PAX Chinese filenames and strips PAX/AppleDouble noise', async () => {
  await withTempDir(async dir => {
    const noticeText = '# 使用须知\n公文排版规范说明。\n'
    const skillMd = '---\nname: gongwen-skill\ndescription: 公文排版与校对技能\n---\n\n# 公文技能\n'
    const npmStyleSkillTgz = buildCustomTarGz([
      { name: 'pax_global_header', type: 'g', body: paxRecord('comment', 'release-commit-abc123') },
      { name: 'package/package.json', type: '0', body: JSON.stringify({ name: 'gongwen-skill', version: '1.3.0', description: 'npm 分发的公文技能' }) },
      { name: 'package/SKILL.md', type: '0', body: skillMd },
      { name: 'package/._SKILL.md', type: '0', body: 'appledouble-junk' },
      { name: 'PaxHeader/使用须知.md', type: 'x', body: Buffer.concat([paxRecord('path', 'package/使用须知.md'), paxRecord('SCHILY.xattr.com.apple.quarantine', '0081;test')]) },
      { name: 'package/使用须知.md', type: '0', body: noticeText },
    ])

    // 1. Direct local .tgz import (also exercises import:ui /api/inspect-file flow)
    const { createImportUiServer } = await import('../tools/cli/import-ui.js')
    const ui = await createImportUiServer({ port: 0 })
    try {
      const inspectRes = await fetch(`${ui.url}/api/inspect-file`, {
        method: 'POST',
        headers: { 'x-file-name': encodeURIComponent('gongwen-skill-1.3.0.tar.gz') },
        body: npmStyleSkillTgz,
      })
      assert.equal(inspectRes.status, 200)
      const inspected = await inspectRes.json()
      assert.equal(inspected.defaults.kind, 'skill')
      assert.equal(inspected.defaults.id, 'gongwen-skill')
      assert.equal(inspected.defaults.version, '1.3.0')

      const buildRes = await fetch(`${ui.url}/api/build`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: inspected.sessionId,
          id: inspected.defaults.id,
          version: inspected.defaults.version,
          name: inspected.defaults.name,
          description: inspected.defaults.description,
          dshRange: inspected.defaults.dshRange,
        }),
      })
      assert.equal(buildRes.status, 200)
      const parsed = readCapabilityUpload(Buffer.from(await buildRes.arrayBuffer()))
      assert.equal(parsed.item.type, 'skill')
      assert.equal(parsed.item.id, 'gongwen-skill')
      assert.equal(parsed.item.version, '1.3.0')
      const inner = readZip(parsed.body)
      assert.ok(inner.has('gongwen-skill/SKILL.md'))
      assert.equal(inner.get('gongwen-skill/使用须知.md')?.toString('utf8'), noticeText)
      assert.equal([...inner.keys()].some(k => k.includes('PaxHeader') || k.includes('._')), false)
    } finally {
      await ui.close()
    }

    // 2. Remote URL .tar.gz import (exercises resolve-source hydrateTarballDepsIfNeeded skip for skills)
    const server = createServer((req, res) => {
      if (req.url === '/gongwen-skill.tar.gz') {
        res.writeHead(200, { 'content-type': 'application/gzip' })
        res.end(npmStyleSkillTgz)
      } else {
        res.writeHead(404).end('not found')
      }
    })
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
    const { port } = server.address()
    try {
      const outZip = join(dir, 'gongwen-url.upload.zip')
      const result = await importExternalCapability(`http://127.0.0.1:${port}/gongwen-skill.tar.gz`, { out: outZip })
      assert.equal(result.kind, 'skill')
      assert.equal(result.id, 'gongwen-skill')
      assert.equal(result.version, '1.3.0')
      const parsed = readCapabilityUpload(await readFile(outZip))
      const inner = readZip(parsed.body)
      assert.equal(inner.get('gongwen-skill/使用须知.md')?.toString('utf8'), noticeText)
    } finally {
      server.close()
    }
  })
})

test('plugin with bundled SKILL.md and PAX Chinese filenames is always detected as plugin across .tgz and .zip', async () => {
  await withTempDir(async dir => {
    const pkgJson = JSON.stringify({
      name: 'demo-ocr-plugin',
      version: '1.0.0',
      type: 'module',
      description: '自带技能的插件',
      engines: { dsh: '>=0.2.1-rc.2 <1.0.0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      bundleDependencies: [],
    })
    const patchYml = 'plugins:\n  ./plugin.js:\n    enabled: true\n'
    const pluginJs = 'export const name = "demo-ocr-plugin"\nexport function apply() {}\n'
    const skillMd = '---\nname: demo-ocr-plugin\ndescription: 插件内置技能\n---\n'
    const notice = '使用须知内容'

    // 1. npm .tgz with PAX header + bundled SKILL.md
    const pluginTgz = buildCustomTarGz([
      { name: 'package/package.json', type: '0', body: pkgJson },
      { name: 'package/cordis.patch.yml', type: '0', body: patchYml },
      { name: 'package/plugin.js', type: '0', body: pluginJs },
      { name: 'package/SKILL.md', type: '0', body: skillMd },
      { name: 'PaxHeader/使用须知.md', type: 'x', body: paxRecord('path', 'package/使用须知.md') },
      { name: 'package/使用须知.md', type: '0', body: notice },
    ])
    const tgzPath = join(dir, 'demo-ocr-plugin-1.0.0.tgz')
    await writeFile(tgzPath, pluginTgz)

    const preparedTgz = await prepareExternalCapability(tgzPath)
    try {
      assert.equal(preparedTgz.defaults.kind, 'plugin')
      assert.equal(preparedTgz.defaults.hasBundledSkill, true)
      const outZip = join(dir, 'plugin-tgz.upload.zip')
      const res = await preparedTgz.finalize({ out: outZip })
      assert.equal(res.kind, 'plugin')
      const parsed = readCapabilityUpload(await readFile(outZip))
      assert.equal(parsed.item.type, 'plugin')
      assert.equal(parsed.item.install.packageName, 'demo-ocr-plugin')
    } finally {
      await preparedTgz.cleanup()
    }

    // 2. .zip containing a DSH plugin with bundled SKILL.md
    const pluginZip = zipFiles(new Map([
      ['demo-ocr-plugin/package.json', Buffer.from(pkgJson)],
      ['demo-ocr-plugin/cordis.patch.yml', Buffer.from(patchYml)],
      ['demo-ocr-plugin/plugin.js', Buffer.from(pluginJs)],
      ['demo-ocr-plugin/SKILL.md', Buffer.from(skillMd)],
      ['demo-ocr-plugin/使用须知.md', Buffer.from(notice)],
    ]))
    const zipPath = join(dir, 'demo-ocr-plugin.zip')
    await writeFile(zipPath, pluginZip)

    const preparedZip = await prepareExternalCapability(zipPath)
    try {
      assert.equal(preparedZip.defaults.kind, 'plugin')
      assert.equal(preparedZip.defaults.hasBundledSkill, true)
      const outZip = join(dir, 'plugin-zip.upload.zip')
      const res = await preparedZip.finalize({ out: outZip })
      assert.equal(res.kind, 'plugin')
      const parsed = readCapabilityUpload(await readFile(outZip))
      assert.equal(parsed.item.type, 'plugin')
      assert.equal(parsed.item.install.packageName, 'demo-ocr-plugin')
    } finally {
      await preparedZip.cleanup()
    }
  })
})

test('npmFiles supports PAX/GNU LongLink paths while still rejecting traversal and symlinks', () => {
  const longDir = 'package/' + 'a'.repeat(60) + '/' + 'b'.repeat(60)
  const longFilePath = `${longDir}/helper.js`
  const longLinkTgz = buildCustomTarGz([
    { name: 'package/package.json', type: '0', body: JSON.stringify({ name: 'long-pkg', version: '1.0.0' }) },
    { name: '././@LongLink', type: 'L', body: `${longFilePath}\0` },
    { name: 'package/truncated', type: '0', body: 'export default 1\n' },
  ])
  assert.equal(readNpmManifest(longLinkTgz).name, 'long-pkg')

  const traversalPaxTgz = buildCustomTarGz([
    { name: 'PaxHeader/evil.js', type: 'x', body: paxRecord('path', 'package/../evil.js') },
    { name: 'package/safe.js', type: '0', body: 'evil' },
  ])
  assert.throws(() => readNpmManifest(traversalPaxTgz), /不安全 npm 制品/)

  const symlinkAfterPaxTgz = buildCustomTarGz([
    { name: 'PaxHeader/link.js', type: 'x', body: paxRecord('path', 'package/link.js') },
    { name: 'package/link.js', type: '2', body: '' },
  ])
  assert.throws(() => readNpmManifest(symlinkAfterPaxTgz), /不安全 npm 制品/)

  const validPluginTgz = buildCustomTarGz([
    {
      name: 'package/package.json',
      type: '0',
      body: JSON.stringify({
        name: 'pax-plugin',
        version: '1.0.0',
        engines: { dsh: '>=0.2.1-rc.2 <1.0.0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        bundleDependencies: [],
      }),
    },
    { name: 'package/cordis.patch.yml', type: '0', body: 'plugins:\n  ./index.js:\n    enabled: true\n' },
    { name: 'PaxHeader/使用须知.md', type: 'x', body: paxRecord('path', 'package/使用须知.md') },
    { name: 'package/使用须知.md', type: '0', body: '中文说明' },
  ])
  const manifest = validateBundle(validPluginTgz, {
    version: '1.0.0',
    install: { packageName: 'pax-plugin' },
    compatibility: { dsh: '>=0.2.1-rc.2 <1.0.0' },
  })
  assert.equal(manifest.name, 'pax-plugin')
})
