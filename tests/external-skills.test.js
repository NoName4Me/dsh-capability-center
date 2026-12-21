import assert from 'node:assert/strict'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { CoreService } from '../apps/dsh-plugin/core/service.js'
import { zipFiles } from '../packages/publisher/pack.js'
import { fakeContext, tempRoot } from './helpers.js'

async function writeSkillDir(root, dirName, content) {
  const dir = join(root, dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), content, 'utf8')
  return dir
}

test('external skills discovery excludes managed skills and classifies manual, disabled, and plugin skills', async () => {
  const home = await tempRoot('dsh-cc-ext-skills-')
  try {
    const skillsRoot = join(home, 'skills')
    const disabledRoot = join(home, 'skills-disabled')
    await writeSkillDir(skillsRoot, 'managed-skill', '---\nname: managed-skill\ndescription: Managed by CC\n---\n# Managed\n')
    await writeSkillDir(skillsRoot, 'my-notes', '---\nname: 我的笔记\ndescription: 手动放入的全局技能\n---\n# 正文内容\n')
    await writeSkillDir(disabledRoot, 'paused-tool', '---\nname: paused-tool\ndescription: 已停用的手动技能\n---\n# Paused\n')

    const runtimeSkills = [
      {
        name: 'managed-skill',
        description: 'Managed by CC',
        provider: 'dsh-cc',
        path: join(skillsRoot, 'managed-skill', 'SKILL.md'),
        content: '# Managed',
        invocation: { modelInvocable: true, userInvocable: true },
      },
      {
        name: 'sample-helper',
        description: '由插件提供的只读技能',
        source: 'plugin',
        provider: 'dsh-cc-sample',
        path: join(home, 'plugins', 'sample', 'SKILL.md'),
        content: '---\nname: sample-helper\ndescription: 由插件提供的只读技能\n---\n# Sample\n',
        invocation: { modelInvocable: true, userInvocable: true },
      },
      {
        name: 'office-pptx',
        description: '由 dsh-office 插件提供的技能（list 不含 content）',
        source: 'plugin',
        provider: 'dsh-office',
        invocation: { modelInvocable: true, userInvocable: true },
      },
    ]
    const ctx = fakeContext({
      skills: {
        async list() { return runtimeSkills },
        async get(name) {
          if (name === 'office-pptx') {
            return {
              name: 'office-pptx',
              description: '由 dsh-office 插件提供的技能',
              provider: 'dsh-office',
              content: '---\nname: office-pptx\n---\n# PPTX 技能正文\n',
            }
          }
          return runtimeSkills.find(item => item.name === name)
        },
        register() { return () => undefined },
      },
    })
    const service = new CoreService(ctx, {
      version: '1.0.4',
      dataRoot: join(home, 'dsh-cc'),
      dshHome: home,
      http: {},
    })
    await service.initialize()
    service.ledger.value.entries['managed-skill'] = {
      id: 'managed-skill',
      type: 'skill',
      version: '1.0.0',
      enabled: true,
      manifest: { id: 'managed-skill', type: 'skill', name: 'Managed', version: '1.0.0' },
      ownedFiles: [],
    }

    const listed = await service.listExternalSkills()
    assert.deepEqual(
      listed.map(item => ({ id: item.id, source: item.source, enabled: item.enabled, manageable: item.manageable })),
      [
        { id: 'manual:my-notes', source: 'manual', enabled: true, manageable: true },
        { id: 'manual-disabled:paused-tool', source: 'manual', enabled: false, manageable: true },
        { id: 'runtime:dsh-office:office-pptx', source: 'plugin', enabled: true, manageable: false },
        { id: 'runtime:dsh-cc-sample:sample-helper', source: 'plugin', enabled: true, manageable: false },
      ],
    )

    const doc = await service.readExternalSkill('manual:my-notes')
    assert.equal(doc.name, '我的笔记')
    assert.match(doc.content, /# 正文内容/u)

    const pluginDoc = await service.readExternalSkill('runtime:dsh-cc-sample:sample-helper')
    assert.match(pluginDoc.content, /# Sample/u)

    const officeDoc = await service.readExternalSkill('runtime:dsh-office:office-pptx')
    assert.match(officeDoc.content, /# PPTX 技能正文/u)

    await service.dispose()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('manual external skills can be disabled, re-enabled, and deleted while symlinks and plugin skills stay protected', async () => {
  const home = await tempRoot('dsh-cc-ext-skills-ops-')
  try {
    const skillsRoot = join(home, 'skills')
    const externalTarget = join(home, 'outside-skill')
    await writeSkillDir(skillsRoot, 'local-helper', '---\nname: local-helper\ndescription: Local helper\n---\n# Helper\n')
    await writeSkillDir(home, 'outside-skill', '---\nname: linked\ndescription: Linked skill\n---\n# Linked\n')
    await symlink(externalTarget, join(skillsRoot, 'linked-skill'))

    const service = new CoreService(fakeContext(), {
      version: '1.0.4',
      dataRoot: join(home, 'dsh-cc'),
      dshHome: home,
      http: {},
    })
    await service.initialize()

    const afterDisable = await service.setExternalSkillEnabled('manual:local-helper', false)
    const disabledItem = afterDisable.find(item => item.dirName === 'local-helper')
    assert.equal(disabledItem.id, 'manual-disabled:local-helper')
    assert.equal(disabledItem.enabled, false)
    assert.match(await readFile(join(home, 'skills-disabled', 'local-helper', 'SKILL.md'), 'utf8'), /# Helper/u)

    const afterEnable = await service.setExternalSkillEnabled('manual-disabled:local-helper', true)
    const enabledItem = afterEnable.find(item => item.dirName === 'local-helper')
    assert.equal(enabledItem.id, 'manual:local-helper')
    assert.equal(enabledItem.enabled, true)

    await assert.rejects(
      service.setExternalSkillEnabled('manual:linked-skill', false),
      error => error?.code === 'skill-readonly',
    )
    await assert.rejects(
      service.deleteExternalSkill('manual:local-helper', false),
      error => error?.code === 'confirm-required',
    )

    const afterDelete = await service.deleteExternalSkill('manual:local-helper', true)
    assert.equal(afterDelete.some(item => item.dirName === 'local-helper'), false)

    await service.dispose()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('local ZIP skill import supports nested and flat archives, filters macOS metadata, and guards conflicts', async () => {
  const home = await tempRoot('dsh-cc-ext-skills-zip-')
  try {
    const service = new CoreService(fakeContext(), {
      version: '1.0.4',
      dataRoot: join(home, 'dsh-cc'),
      dshHome: home,
      http: {},
    })
    await service.initialize()
    service.ledger.value.entries['managed-skill'] = {
      id: 'managed-skill',
      type: 'skill',
      version: '1.0.0',
      enabled: true,
      manifest: { id: 'managed-skill', type: 'skill', name: 'Managed', version: '1.0.0' },
      ownedFiles: [],
    }

    // 1. Nested ZIP with macOS __MACOSX / .DS_Store junk
    const nestedZip = zipFiles(new Map([
      ['team-sop/SKILL.md', Buffer.from('---\nname: 团队规范\ndescription: 导入的团队技能\n---\n# SOP v1\n', 'utf8')],
      ['team-sop/scripts/check.py', Buffer.from('print("ok")\n', 'utf8')],
      ['__MACOSX/team-sop/._SKILL.md', Buffer.from('junk', 'utf8')],
      ['team-sop/.DS_Store', Buffer.from('junk', 'utf8')],
    ]))
    const first = await service.importExternalSkillZip(nestedZip, { fileName: 'team-sop.zip' })
    assert.equal(first.imported.dirName, 'team-sop')
    assert.equal(first.imported.name, '团队规范')
    assert.equal(first.imported.overwritten, false)
    assert.equal(first.skills.some(item => item.id === 'manual:team-sop'), true)
    assert.match(await readFile(join(home, 'skills', 'team-sop', 'SKILL.md'), 'utf8'), /# SOP v1/u)

    // 2. Conflict without overwrite returns 409; overwrite=true replaces cleanly
    const updatedZip = zipFiles(new Map([
      ['team-sop/SKILL.md', Buffer.from('---\nname: 团队规范\ndescription: 更新版\n---\n# SOP v2\n', 'utf8')],
    ]))
    await assert.rejects(
      service.importExternalSkillZip(updatedZip, { fileName: 'team-sop.zip', overwrite: false }),
      error => error?.code === 'skill-target-exists' && error?.status === 409,
    )
    const replaced = await service.importExternalSkillZip(updatedZip, { fileName: 'team-sop.zip', overwrite: true })
    assert.equal(replaced.imported.overwritten, true)
    assert.match(await readFile(join(home, 'skills', 'team-sop', 'SKILL.md'), 'utf8'), /# SOP v2/u)

    // 3. Flat ZIP derives directory name from frontmatter name
    const flatZip = zipFiles(new Map([
      ['SKILL.md', Buffer.from('---\nname: flat-helper\ndescription: 扁平包技能\n---\n# Flat\n', 'utf8')],
    ]))
    const flatImported = await service.importExternalSkillZip(flatZip, { fileName: 'download.zip' })
    assert.equal(flatImported.imported.dirName, 'flat-helper')
    assert.equal(flatImported.skills.some(item => item.id === 'manual:flat-helper'), true)

    // 4. Rejects missing SKILL.md
    const invalidZip = zipFiles(new Map([
      ['README.md', Buffer.from('# Not a skill\n', 'utf8')],
    ]))
    await assert.rejects(
      service.importExternalSkillZip(invalidZip, { fileName: 'bad.zip' }),
      error => error?.code === 'missing-skill-md',
    )

    // 5. Rejects overwriting Capability Center managed skill
    const managedConflictZip = zipFiles(new Map([
      ['managed-skill/SKILL.md', Buffer.from('---\nname: managed-skill\n---\n# Hijack\n', 'utf8')],
    ]))
    await assert.rejects(
      service.importExternalSkillZip(managedConflictZip, { fileName: 'managed-skill.zip', overwrite: true }),
      error => error?.code === 'managed-skill-conflict' && error?.status === 409,
    )

    await service.dispose()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
