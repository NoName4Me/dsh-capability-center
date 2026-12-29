import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { signedCatalog, verifyCatalog, pluginDescriptor } from '../packages/protocol/index.js'
import { satisfies } from '../packages/protocol/semver.js'
import { validateCoreManifest } from '../apps/dsh-plugin/bootstrap/lib/supervisor.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { root } from './helpers.js'
test('签名验证与篡改拒绝',()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519')
  const value={schemaVersion:2,revision:1,items:[]}
  const signed=signedCatalog(value,privateKey)
  assert.deepEqual(verifyCatalog(signed,publicKey),value)
  assert.throws(()=>verifyCatalog({...signed,revision:2},publicKey))
})
test('Bundle 继承 npm 身份并拒绝未实现组件',()=>{
  const p={name:'@team/sample',version:'1.0.0',description:'测试',engines:{dsh:'>=0.2.1-rc.2'},dsh:{bundle:{patch:'./cordis.patch.yml'}}}
  assert.equal(pluginDescriptor(p).id,'sample')
  assert.throws(()=>pluginDescriptor(p,{version:'2.0.0'}))
  assert.throws(()=>pluginDescriptor(p,{components:[{}]}))
  assert.deepEqual(pluginDescriptor(p,{python:{requirements:[]}}).runtime.python,{requirements:[]})
  assert.equal(pluginDescriptor({...p,dsh:{bundle:{patch:['./cordis.patch.yml']}}}).id,'sample')
})
test('官方能力包名由能力 ID 派生且 ID 不得携带保留前缀',()=>{
  const base={version:'1.0.0',description:'测试',engines:{dsh:'>=0.2.1-rc.2'},dsh:{bundle:{patch:'./cordis.patch.yml'}},capability:{id:'sample'}}
  assert.equal(pluginDescriptor({...base,name:'dsh-cc-sample'}).install.packageName,'dsh-cc-sample')
  assert.throws(()=>pluginDescriptor({...base,name:'dsh-cc-samp'}),/官方插件包名/u)
  assert.throws(()=>pluginDescriptor({...base,name:'dsh-cc-sample',capability:{id:'dsh-cc-sample'}}),/保留前缀/u)
  assert.equal(pluginDescriptor({...base,name:'@team/sample'}).install.packageName,'@team/sample')
})
test('官方引导、核心与能力兼容范围覆盖 DSH 0.2.1-rc.2 至 0.3.0-rc.4',()=>{
  const supported = ['0.2.1-rc.2', '0.2.1-rc.5-win7', '0.2.2-rc.3', '0.3.0-rc.2', '0.3.0-rc.4', '0.3.0']
  const unsupported = ['0.2.1-rc.1', '0.4.0']
  const bootstrapPkg = JSON.parse(readFileSync(join(root, 'apps/dsh-plugin/bootstrap/package.json'), 'utf8'))
  const coreManifest = JSON.parse(readFileSync(join(root, 'apps/dsh-plugin/core/manifest.json'), 'utf8'))
  const officialRanges = [
    bootstrapPkg.engines.dsh,
    coreManifest.compatibility.dsh,
    JSON.parse(readFileSync(join(root, 'capabilities/ofd-tools/capability.meta.json'), 'utf8')).compatibility.dsh,
    JSON.parse(readFileSync(join(root, 'capabilities/office-enhancement/capability.meta.json'), 'utf8')).compatibility.dsh,
    JSON.parse(readFileSync(join(root, 'capabilities/offline-ocr/package.json'), 'utf8')).engines.dsh,
  ]
  for (const range of officialRanges) {
    for (const ver of supported) assert.equal(satisfies(ver, range), true, `${ver} should satisfy ${range}`)
    for (const ver of unsupported) assert.equal(satisfies(ver, range), false, `${ver} should not satisfy ${range}`)
  }
  for (const ver of supported) {
    assert.equal(validateCoreManifest(coreManifest, ver), true, `core manifest should accept DSH ${ver}`)
  }
  assert.equal(validateCoreManifest(coreManifest, '0.4.0'), false)
  assert.equal(validateCoreManifest({ ...coreManifest, compatibility: { ...coreManifest.compatibility, dsh: '>=0.2.1-rc.2 <0.2.3' } }, '0.3.0-rc.4'), false)
})

test('目录协议可选 scenarios 字段向后兼容并校验非法值', async () => {
  const { validateCatalog } = await import('../packages/protocol/manifest.js')
  const baseItem = {
    id: 'demo-skill',
    name: '示例能力',
    version: '1.0.0',
    category: 'skill',
    summary: '用于测试业务场景字段',
    artifact: { url: '/packages/demo-skill/1.0.0/demo-skill.zip', sha256: 'a'.repeat(64), size: 128 },
    install: { target: 'skills' },
    compatibility: { dsh: '>=0.2.1-rc.2 <0.4.0' },
  }
  const withoutScenarios = validateCatalog({ schemaVersion: 2, revision: 1, items: [baseItem] })
  assert.equal(withoutScenarios.items[0].scenarios, undefined)

  const withScenarios = validateCatalog({
    schemaVersion: 2,
    revision: 2,
    items: [{ ...baseItem, scenarios: ['文档办公', '信息检索', '文档办公'] }],
  })
  assert.deepEqual(withScenarios.items[0].scenarios, ['文档办公', '信息检索'])

  assert.throws(
    () => validateCatalog({ schemaVersion: 2, revision: 3, items: [{ ...baseItem, scenarios: '文档办公' }] }),
    /scenarios/u,
  )
  assert.throws(
    () => validateCatalog({ schemaVersion: 2, revision: 4, items: [{ ...baseItem, scenarios: [''] }] }),
    /scenarios/u,
  )

  const pkg = {
    name: 'dsh-cc-sample',
    version: '1.0.0',
    description: '测试',
    engines: { dsh: '>=0.2.1-rc.2' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    capability: { id: 'sample', scenarios: ['图像识字', '文档办公'] },
  }
  assert.deepEqual(pluginDescriptor(pkg).scenarios, ['图像识字', '文档办公'])
})

test('目录协议可选 trial.enabled 字段支持禁用去使用入口并校验类型', async () => {
  const { validateCatalog } = await import('../packages/protocol/manifest.js')
  const baseItem = {
    id: 'demo-skill',
    name: '示例能力',
    version: '1.0.0',
    category: 'skill',
    summary: '用于测试 trial.enabled 字段',
    artifact: { url: '/packages/demo-skill/1.0.0/demo-skill.zip', sha256: 'a'.repeat(64), size: 128 },
    install: { target: 'skills' },
    compatibility: { dsh: '>=0.2.1-rc.2 <0.4.0' },
  }
  const disabled = validateCatalog({
    schemaVersion: 2,
    revision: 5,
    items: [{ ...baseItem, trial: { prompt: '请先询问文件路径', enabled: false } }],
  })
  assert.equal(disabled.items[0].trial.enabled, false)
  assert.equal(disabled.items[0].trial.prompt, '请先询问文件路径')

  assert.throws(
    () => validateCatalog({
      schemaVersion: 2,
      revision: 6,
      items: [{ ...baseItem, trial: { prompt: '请先询问文件路径', enabled: 'false' } }],
    }),
    /enabled/u,
  )
})
