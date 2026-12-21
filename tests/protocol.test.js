import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { signedCatalog, verifyCatalog, pluginDescriptor } from '../packages/protocol/index.js'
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
