import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readCapabilityUpload } from '../packages/publisher/index.js'
import { readZip } from '../apps/dsh-plugin/core/lib/archive.js'
import { zipFiles } from '../packages/capability-sdk/pack.js'
import { importExternalCapability, packNpmTarballFromFiles } from '../packages/capability-sdk/import.js'

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cc-import-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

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

test('importExternalCapability converts a pre-packed plugin .tgz and rejects plugins missing bundled deps', async () => {
  await withTempDir(async dir => {
    const tgzBytes = packNpmTarballFromFiles(new Map([
      ['package.json', Buffer.from(JSON.stringify({
        name: 'community-ping',
        version: '1.0.0',
        type: 'module',
        description: '简单探活插件',
        engines: { dsh: '>=0.2.1-rc.2 <1.0.0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        bundleDependencies: [],
      }))],
      ['cordis.patch.yml', Buffer.from('plugins:\n  ./plugin.js:\n    enabled: true\n')],
      ['plugin.js', Buffer.from('export const name = "community-ping"\nexport function apply() {}\n')],
    ]))
    const tgzPath = join(dir, 'community-ping-1.0.0.tgz')
    await writeFile(tgzPath, tgzBytes)

    const outZip = join(dir, 'community-ping.upload.zip')
    const result = await importExternalCapability(tgzPath, { out: outZip })
    assert.equal(result.kind, 'plugin')
    assert.equal(result.id, 'community-ping')
    const parsed = readCapabilityUpload(await readFile(outZip))
    assert.equal(parsed.item.install.packageName, 'community-ping')

    // Missing bundled dependency in plugin directory should fail offline validation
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
  })
})

test('importExternalCapability rejects reserved official prefix and multi-skill directories', async () => {
  await withTempDir(async dir => {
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
