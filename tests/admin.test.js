import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { Store } from '../apps/admin/store.js'
import { createAdmin } from '../apps/admin/server.js'
import { pluginDescriptor, sha256 } from '../packages/protocol/index.js'
import { parseTarGz } from '../packages/protocol/archive.js'
import { makeCapabilityZip, zipFiles } from '../packages/publisher/pack.js'
import { readCapabilityUpload, validateBundle } from '../packages/publisher/index.js'
const token='test-admin-token-at-least-24-characters'
const usage={steps:['安装','使用'],inputs:'输入',output:'输出',example:'示例'}
const desc=(id,version='1.0.0')=>({id,type:'skill',name:id,version,description:'测试技能',usage,trial:{prompt:'试用'},checks:[{type:'skill-discovery',name:id}],dependencies:[]})
const ref=(path,body)=>({path,sha256:sha256(body),bytes:body.length})
function fixture(id,version='1.0.0'){
 const body=zipFiles(new Map([[id+'/SKILL.md',Buffer.from('---\nname: '+id+'\ndescription: 测试\n---\n正文 '+version)]]))
 const item={...desc(id,version),artifact:ref('payload/skill.zip',body)}
 return {body,item,upload:makeCapabilityZip(item,new Map([[item.artifact.path,body]]))}
}
test('上传、发布、目录、下架、撤回、权限与组合引用',async()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-admin-')),store=new Store(root),server=createAdmin({store,token})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const base='http://127.0.0.1:'+server.address().port
 const upload=(bytes,auth=true)=>fetch(base+'/api/admin/upload',{method:'POST',headers:{'content-type':'application/zip',...(auth?{authorization:'Bearer '+token}:{})},body:bytes})
 const change=(id,version,action)=>fetch(base+'/api/admin/change',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({id,version,action})})
 try{
 const page=await fetch(base+'/')
 assert.equal(page.status,200)
 assert.match(await page.text(),/id="root"/u)
 const script=await fetch(base+'/app.js')
 assert.equal(script.status,200)
 assert.match(script.headers.get('content-type')??'',/text\/javascript/u)
 assert.match(await script.text(),/api\/admin\//u)
 const styles=await fetch(base+'/style.css')
 assert.equal(styles.status,200)
 assert.match(styles.headers.get('content-type')??'',/text\/css/u)
 const a=fixture('fixture')
 assert.equal((await upload(a.upload,false)).status,401)
 assert.equal((await upload(Buffer.from('bad'))).status,400)
 const firstUpload=await upload(a.upload)
 assert.equal(firstUpload.status,201)
 assert.equal((await firstUpload.json()).alreadyExists,undefined)
 const dupUpload=await upload(a.upload)
 assert.equal(dupUpload.status,201)
 assert.equal((await dupUpload.json()).alreadyExists,true)
 assert.equal((await fetch(base+'/packages/'+sha256(a.body)+'.zip')).status,404)
 const path='/packages/fixture/1.0.0/skill.zip'
 const sourcePath='/uploads/fixture/1.0.0/source.zip'
 assert.deepEqual(readFileSync(join(root, sourcePath.slice(1))), a.upload)
 assert.deepEqual(readFileSync(join(root, path.slice(1))), a.body)
 assert.equal((await fetch(base+sourcePath)).status,404)
 assert.equal((await fetch(base+path)).status,404)
 assert.equal((await change('fixture','1.0.0','publish')).status,200)
 const catalog=await fetch(base+'/catalog.json')
 const [published] = (await catalog.json()).items
 assert.equal(published.id,'fixture')
 assert.equal(published.artifact.path,path.slice(1))
 assert.equal(published.artifact.sha256,sha256(a.body))
 assert.equal((await fetch(base+'/catalog.json',{headers:{'if-none-match':catalog.headers.get('etag')}})).status,304)
 assert.deepEqual(Buffer.from(await (await fetch(base+path)).arrayBuffer()),a.body)
 const conflict=makeCapabilityZip({...a.item,name:'different'},new Map([[a.item.artifact.path,a.body]]))
 const conflictRes=await upload(conflict)
 assert.equal(conflictRes.status,400)
 assert.match((await conflictRes.json()).error,/已登记版本不可覆盖/u)
 assert.deepEqual(readFileSync(join(root, sourcePath.slice(1))), a.upload)
 const combo={...desc('combo'),type:'composite',checks:[{type:'dependencies-ready'}],dependencies:[{id:'fixture',version:'1.0.0'}]}
 assert.equal((await upload(makeCapabilityZip(combo,new Map()))).status,201)
 assert.equal((await change('combo','1.0.0','publish')).status,200)
 assert.equal((await change('fixture','1.0.0','delist')).status,400)
 assert.equal((await upload(fixture('fixture','1.1.0').upload)).status,201)
 assert.equal((await change('fixture','1.1.0','publish')).status,200)
 assert.deepEqual(Buffer.from(await (await fetch(base+'/packages/fixture/1.1.0/skill.zip')).arrayBuffer()),fixture('fixture','1.1.0').body)
 assert.equal((await change('combo','1.0.0','delist')).status,200)
 assert.equal((await change('fixture','1.0.0','delist')).status,200)
 assert.equal((await change('fixture','1.0.0','revoke')).status,200)
 assert.equal((await fetch(base+path)).status,404)
 assert.equal((await change('fixture','1.0.0','publish')).status,400)
 assert.equal((await fetch(base+'/api/admin/import',{method:'POST',headers:{authorization:'Bearer '+token}})).status,405)
 }finally{await new Promise(r=>server.close(r));store.close();rmSync(root,{recursive:true,force:true})}
})
test('真实 npm pack 必须包含 Bundle patch 与依赖闭包',()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-npm-pack-')),pkg=join(root,'pkg')
 mkdirSync(pkg)
 const manifest={name:'fixture-bundle',version:'1.0.0',description:'fixture',engines:{dsh:'>=0.2.1-rc.2'},dsh:{bundle:{patch:'./cordis.patch.yml'}},capability:{title:'测试能力'}}
 const pack=()=>{
  writeFileSync(join(pkg,'package.json'),JSON.stringify(manifest));writeFileSync(join(pkg,'cordis.patch.yml'),'plugins: []\n')
  const [result]=JSON.parse(execFileSync('npm',['pack','--ignore-scripts','--json','--pack-destination',root],{cwd:pkg,encoding:'utf8'}))
  return readFileSync(join(root,result.filename))
 }
 try{
 const body=pack(),item={...pluginDescriptor(manifest),artifact:ref('payload/plugin.tgz',body)}
 assert.equal(readCapabilityUpload(makeCapabilityZip(item,new Map([[item.artifact.path,body]]))).item.name,'测试能力')
 manifest.dependencies={absent:'1.0.0'};manifest.bundleDependencies=['absent']
 assert.throws(()=>validateBundle(pack(),item),/缺少 npm/)
 }finally{rmSync(root,{recursive:true,force:true})}
})
test('wheelhouse 必须含全部锁定 wheel；拒绝多余文件和摘要篡改',()=>{
 const a=fixture('wheel-fixture'),wheelName='tabulate-0.9.0-py3-none-any.whl'
 const wheel=readFileSync(new URL('./fixtures/'+wheelName,import.meta.url))
 const house=zipFiles(new Map([[wheelName,wheel]]))
 const item={...a.item,runtime:{python:{requirements:[{name:'tabulate',version:'0.9.0',hashes:[sha256(wheel)]}]},assets:[{name:'wheelhouse',format:'zip',...ref('payload/wheelhouse.zip',house)}]}}
 const files=new Map([[a.item.artifact.path,a.body],['payload/wheelhouse.zip',house]])
 const staged = readCapabilityUpload(makeCapabilityZip(item, files))
 const root = mkdtempSync(join(tmpdir(), 'dsh-admin-assets-'))
 const store = new Store(root)
 try {
  const path = 'packages/wheel-fixture/1.0.0/assets/wheelhouse.zip'
  store.stage(staged)
  assert.deepEqual(readFileSync(join(root, path)), house)
  store.change(item.id, item.version, 'publish')
  assert.equal(store.catalog().items[0].runtime.assets[0].path, path)
  assert.deepEqual(store.artifact(path), house)
 } finally {
  store.close()
  rmSync(root, {recursive:true, force:true})
 }
 assert.throws(()=>makeCapabilityZip({...item,runtime:{python:item.runtime.python}},files),/wheelhouse/)
 assert.throws(()=>makeCapabilityZip(item,new Map([...files,['payload/extra.bin',Buffer.from('x')]])),/未声明/)
 assert.throws(()=>makeCapabilityZip(item,new Map([[a.item.artifact.path,Buffer.from('x')],['payload/wheelhouse.zip',house]])),/摘要/)
})
test('核心也只通过上传与发布提供更新索引',()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-core-upload-')),store=new Store(root)
 try{
 const m={name:'dsh-cc-core',version:'1.0.0',schemaVersion:1,protocolVersion:1,entry:'engine/index.js',compatibility:{dsh:'0.2.1-rc.2',os:['darwin'],arch:['arm64']}}
 const core=zipFiles(new Map([['manifest.json',Buffer.from(JSON.stringify(m))],['package.json',Buffer.from('{"type":"module"}')],['engine/index.js',Buffer.from('export {}')],['page/index.html',Buffer.from('<html></html>')]]))
 const item={id:m.name,version:m.version,type:'core',artifact:ref('payload/core.zip',core)}
 store.stage(readCapabilityUpload(makeCapabilityZip(item,new Map([[item.artifact.path,core]]))))
 assert.deepEqual(readFileSync(join(root, 'packages', m.name, m.version, 'core.zip')), core)
 assert.equal(store.coreIndex().releases.length,0)
 store.change(item.id,item.version,'publish')
 assert.equal(store.catalog().items.length,0);assert.equal(store.coreIndex().releases.length,1)
 assert.deepEqual(store.coreArtifact('/core/dsh-cc-core-1.0.0.zip'),core)
 store.change(item.id,item.version,'revoke');assert.equal(store.coreIndex().releases.length,0)
 }finally{store.close();rmSync(root,{recursive:true,force:true})}
})
test('引导包走独立只读通道，支持无版本号最新版与缺失版本回退',async()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-bootstrap-')),store=new Store(root)
 const server=createAdmin({store,token})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const base='http://127.0.0.1:'+server.address().port
 const v1Name='dsh-cc-bootstrap-1.0.0.tgz',v1Body=Buffer.from('fake-tgz-bytes-1.0.0')
 const v2Name='dsh-cc-bootstrap-1.0.6.tgz',v2Body=Buffer.from('fake-tgz-bytes-1.0.6')
 try{
  assert.deepEqual(store.platformPackages(),[])
  assert.equal((await fetch(base+'/bootstrap/dsh-cc-bootstrap.tgz')).status,404)
  assert.equal((await fetch(base+'/bootstrap/'+v1Name)).status,404)
  assert.equal((await fetch(base+'/bootstrap/dsh-cc-bootstrap-9.9.9.tgz')).status,404)

  writeFileSync(join(root,'bootstrap',v1Name),v1Body)
  const index=await (await fetch(base+'/bootstrap-index.json')).json()
  assert.equal(index.schemaVersion,1)
  assert.deepEqual(index.packages.map(p=>[p.name,p.version,p.bytes]),[[v1Name,'1.0.0',v1Body.length]])

  const exactV1=await fetch(base+'/bootstrap/'+v1Name)
  assert.equal(exactV1.status,200)
  assert.equal(exactV1.headers.get('content-type'),'application/octet-stream')
  assert.equal(exactV1.headers.get('x-dsh-cc-bootstrap-version'),'1.0.0')
  assert.equal(exactV1.headers.get('x-dsh-cc-bootstrap-fallback'),null)
  assert.deepEqual(Buffer.from(await exactV1.arrayBuffer()),v1Body)

  const latestV1=await fetch(base+'/bootstrap/dsh-cc-bootstrap.tgz')
  assert.equal(latestV1.status,200)
  assert.equal(latestV1.headers.get('x-dsh-cc-bootstrap-version'),'1.0.0')
  assert.equal(latestV1.headers.get('x-dsh-cc-bootstrap-fallback'),null)
  assert.match(latestV1.headers.get('content-disposition')??'',/dsh-cc-bootstrap-1\.0\.0\.tgz/u)
  assert.deepEqual(Buffer.from(await latestV1.arrayBuffer()),v1Body)
  const v1Etag=latestV1.headers.get('etag')

  // 上传更高版本后，无版本号地址和不存在的版本均自动返回最新 1.0.6，既有旧版本仍精确返回。
  writeFileSync(join(root,'bootstrap',v2Name),v2Body)
  const latestV2=await fetch(base+'/bootstrap/dsh-cc-bootstrap.tgz',{headers:{'if-none-match':v1Etag}})
  assert.equal(latestV2.status,200)
  assert.equal(latestV2.headers.get('x-dsh-cc-bootstrap-version'),'1.0.6')
  assert.equal(latestV2.headers.get('x-dsh-cc-bootstrap-fallback'),null)
  assert.match(latestV2.headers.get('content-disposition')??'',/dsh-cc-bootstrap-1\.0\.6\.tgz/u)
  assert.deepEqual(Buffer.from(await latestV2.arrayBuffer()),v2Body)

  const fallbackMissing=await fetch(base+'/bootstrap/dsh-cc-bootstrap-9.9.9.tgz')
  assert.equal(fallbackMissing.status,200)
  assert.equal(fallbackMissing.headers.get('x-dsh-cc-bootstrap-version'),'1.0.6')
  assert.equal(fallbackMissing.headers.get('x-dsh-cc-bootstrap-fallback'),'latest')
  assert.match(fallbackMissing.headers.get('content-disposition')??'',/dsh-cc-bootstrap-1\.0\.6\.tgz/u)
  assert.deepEqual(Buffer.from(await fallbackMissing.arrayBuffer()),v2Body)

  const stillExactV1=await fetch(base+'/bootstrap/'+v1Name)
  assert.equal(stillExactV1.status,200)
  assert.equal(stillExactV1.headers.get('x-dsh-cc-bootstrap-version'),'1.0.0')
  assert.deepEqual(Buffer.from(await stillExactV1.arrayBuffer()),v1Body)

  // 下载统计按实际下发的版本记账，不会记录不存在的 9.9.9。
  const stats=store.downloadStats()
  assert.equal(stats.byVersion.some(r=>r.id==='dsh-cc-bootstrap'&&r.version==='9.9.9'),false)
  assert.equal(stats.byVersion.find(r=>r.id==='dsh-cc-bootstrap'&&r.version==='1.0.6')?.count,2)
  assert.equal(stats.byVersion.find(r=>r.id==='dsh-cc-bootstrap'&&r.version==='1.0.0')?.count,3)

  // 平台包不进能力目录，也不受管理令牌保护；非法或越界路径仍返回 404。
  assert.equal(store.catalog().items.length,0)
  assert.equal((await fetch(base+'/bootstrap/..%2Fcatalog.sqlite')).status,404)
  assert.equal((await fetch(base+'/bootstrap/dsh-cc-bootstrap-..tgz')).status,404)
  assert.equal((await fetch(base+'/bootstrap/notes.txt')).status,404)
  assert.equal((await fetch(base+'/bootstrap/')).status,404)
 }finally{
  await new Promise(r=>server.close(r))
  store.close()
  rmSync(root,{recursive:true,force:true})
 }
})

test('健康检查、流式字节范围下载、ETag、HEAD、nosniff 与认证限流',async()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-admin-ops-')),store=new Store(root),server=createAdmin({store,token})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const base='http://127.0.0.1:'+server.address().port
 try{
  const healthz=await fetch(base+'/healthz')
  assert.equal(healthz.status,200)
  const healthzBody=await healthz.json()
  assert.equal(healthzBody.ok,true)
  assert.equal(healthzBody.revision,0)

  assert.equal((await fetch(base+'/api/admin/health')).status,401)
  const a=fixture('ops-skill','1.0.0')
  const uploadRes=await fetch(base+'/api/admin/upload',{
   method:'POST',
   headers:{'content-type':'application/zip; charset=binary',authorization:'Bearer '+token},
   body:a.upload,
  })
  assert.equal(uploadRes.status,201)
  assert.equal((await fetch(base+'/api/admin/change',{
   method:'POST',
   headers:{'content-type':'application/json',authorization:'Bearer '+token},
   body:JSON.stringify({id:'ops-skill',version:'1.0.0',action:'publish'}),
  })).status,200)

  const pkgUrl=base+'/packages/ops-skill/1.0.0/skill.zip'
  const headRes=await fetch(pkgUrl,{method:'HEAD'})
  assert.equal(headRes.status,200)
  assert.equal(headRes.headers.get('x-content-type-options'),'nosniff')
  assert.equal(headRes.headers.get('accept-ranges'),'bytes')
  assert.equal(Number(headRes.headers.get('content-length')),a.body.length)
  const etag=headRes.headers.get('etag')
  assert.ok(etag)
  assert.equal((await fetch(pkgUrl,{headers:{'if-none-match':etag}})).status,304)

  const rangeRes=await fetch(pkgUrl,{headers:{range:'bytes=0-3'}})
  assert.equal(rangeRes.status,206)
  assert.equal(rangeRes.headers.get('content-range'),`bytes 0-3/${a.body.length}`)
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()),a.body.subarray(0,4))
  assert.equal((await fetch(pkgUrl,{headers:{range:'bytes=9999999-'}})).status,416)

  const adminHealth=await (await fetch(base+'/api/admin/health',{headers:{authorization:'Bearer '+token}})).json()
  assert.equal(adminHealth.ok,true)
  assert.equal(adminHealth.checkedFiles,1)
  assert.ok(adminHealth.storage.packagesBytes>=a.body.length)

  // Tamper artifact on disk and confirm integrity check reports corruption.
  writeFileSync(join(root,'packages','ops-skill','1.0.0','skill.zip'),Buffer.from('corrupted'))
  const brokenHealth=await (await fetch(base+'/api/admin/health',{headers:{authorization:'Bearer '+token}})).json()
  assert.equal(brokenHealth.ok,false)
  assert.equal(brokenHealth.corruptedFiles.length,1)

  for(let i=0;i<20;i+=1){
   const r=await fetch(base+'/api/admin/versions',{headers:{authorization:'Bearer wrong-token'}})
   assert.equal(r.status,401)
  }
  const throttled=await fetch(base+'/api/admin/versions',{headers:{authorization:'Bearer wrong-token'}})
  assert.equal(throttled.status,429)
 }finally{
  await new Promise(r=>server.close(r))
  store.close()
  rmSync(root,{recursive:true,force:true})
 }
})

function makeBootstrapTgz(manifest){
 const body=Buffer.from(JSON.stringify(manifest))
 const header=Buffer.alloc(512,0)
 header.write('package/package.json',0,'utf8')
 header.write('0000644\0',100,'utf8')
 header.write('0000000\0',108,'utf8')
 header.write('0000000\0',116,'utf8')
 header.write(body.length.toString(8).padStart(11,'0')+'\0',124,'utf8')
 header.write('00000000000\0',136,'utf8')
 header.write('        ',148,'utf8')
 header.write('0',156,'utf8')
 header.write('ustar\0',257,'utf8')
 header.write('00',263,'utf8')
 let sum=0
 for(const byte of header)sum+=byte
 header.write(sum.toString(8).padStart(6,'0')+'\0 ',148,'utf8')
 const pad=Buffer.alloc((512-(body.length%512))%512,0)
 return gzipSync(Buffer.concat([header,body,pad,Buffer.alloc(1024,0)]))
}

test('管理端生产运维闭环：草稿删除、引导包上传、在线快照备份与零隐私下载计数',async()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-admin-prod-'))
 const backupRoot=mkdtempSync(join(tmpdir(),'dsh-admin-bkp-'))
 const store=new Store(root),server=createAdmin({store,token})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const base='http://127.0.0.1:'+server.address().port
 const auth={authorization:'Bearer '+token}
 try{
  // 1. Worker-thread upload + concurrent /catalog.json read
  const draft=fixture('draft-skill','0.1.0')
  const pub=fixture('pub-skill','1.0.0')
  const [u1,catRes]=await Promise.all([
   fetch(base+'/api/admin/upload',{method:'POST',headers:{...auth,'content-type':'application/zip'},body:draft.upload}),
   fetch(base+'/catalog.json'),
  ])
  assert.equal(u1.status,201)
  assert.equal(catRes.status,200)
  const u2=await fetch(base+'/api/admin/upload',{method:'POST',headers:{...auth,'content-type':'application/zip'},body:pub.upload})
  assert.equal(u2.status,201)

  // 2. Publish pub-skill, then delete unpublished draft-skill
  assert.equal((await fetch(base+'/api/admin/change',{
   method:'POST',
   headers:{...auth,'content-type':'application/json'},
   body:JSON.stringify({id:'pub-skill',version:'1.0.0',action:'publish'}),
  })).status,200)

  const delPublished=await fetch(base+'/api/admin/delete-draft',{
   method:'POST',
   headers:{...auth,'content-type':'application/json'},
   body:JSON.stringify({id:'pub-skill',version:'1.0.0'}),
  })
  assert.equal(delPublished.status,400)

  const delDraft=await fetch(base+'/api/admin/delete-draft',{
   method:'POST',
   headers:{...auth,'content-type':'application/json'},
   body:JSON.stringify({id:'draft-skill',version:'0.1.0'}),
  })
  assert.equal(delDraft.status,200)
  assert.equal(existsSync(join(root,'packages','draft-skill','0.1.0')),false)
  assert.equal(existsSync(join(root,'uploads','draft-skill','0.1.0')),false)
  assert.equal(store.list().some(v=>v.id==='draft-skill'),false)

  // 3. Upload valid Bootstrap .tgz via API and reject mismatched filename/manifest
  const tgz=makeBootstrapTgz({name:'dsh-cc-bootstrap',version:'0.3.5',type:'module',dsh:{bundle:{patch:'./cordis.patch.yml'}}})
  const badBoot=await fetch(base+'/api/admin/bootstrap?filename=dsh-cc-bootstrap-0.9.9.tgz',{
   method:'POST',
   headers:{...auth,'content-type':'application/octet-stream'},
   body:tgz,
  })
  assert.equal(badBoot.status,400)

  const okBoot=await fetch(base+'/api/admin/bootstrap?filename=dsh-cc-bootstrap-0.3.5.tgz',{
   method:'POST',
   headers:{...auth,'content-type':'application/octet-stream'},
   body:tgz,
  })
  assert.equal(okBoot.status,201)
  assert.equal((await okBoot.json()).alreadyExists,undefined)
  const dupBoot=await fetch(base+'/api/admin/bootstrap?filename=dsh-cc-bootstrap-0.3.5.tgz',{
   method:'POST',
   headers:{...auth,'content-type':'application/octet-stream'},
   body:tgz,
  })
  assert.equal(dupBoot.status,201)
  assert.equal((await dupBoot.json()).alreadyExists,true)
  const modifiedTgz=makeBootstrapTgz({name:'dsh-cc-bootstrap',version:'0.3.5',description:'changed',type:'module',dsh:{bundle:{patch:'./cordis.patch.yml'}}})
  const conflictBoot=await fetch(base+'/api/admin/bootstrap?filename=dsh-cc-bootstrap-0.3.5.tgz',{
   method:'POST',
   headers:{...auth,'content-type':'application/octet-stream'},
   body:modifiedTgz,
  })
  assert.equal(conflictBoot.status,400)
  assert.match((await conflictBoot.json()).error,/已登记的引导包版本不可覆盖/u)
  const bootIndex=await (await fetch(base+'/bootstrap-index.json')).json()
  assert.deepEqual(bootIndex.packages.map(p=>p.name),['dsh-cc-bootstrap-0.3.5.tgz'])

  // 4. Download stats increment on GET, NOT on HEAD
  const pkgUrl=base+'/packages/pub-skill/1.0.0/skill.zip'
  assert.equal((await fetch(pkgUrl,{method:'HEAD'})).status,200)
  let stats=await (await fetch(base+'/api/admin/stats',{headers:auth})).json()
  assert.equal(stats.totalDownloads,0)

  assert.equal((await fetch(pkgUrl)).status,200)
  assert.equal((await fetch(pkgUrl)).status,200)
  assert.equal((await fetch(base+'/bootstrap/dsh-cc-bootstrap-0.3.5.tgz')).status,200)
  stats=await (await fetch(base+'/api/admin/stats',{headers:auth})).json()
  assert.equal(stats.totalDownloads,3)
  assert.equal(stats.byCapability['pub-skill'],2)
  assert.equal(stats.byCapability['dsh-cc-bootstrap'],1)

  // 5. Consistent online backup (VACUUM INTO) produces verifiable SQLite snapshot + manifest
  const bkpRes=await fetch(base+'/api/admin/backup',{
   method:'POST',
   headers:{...auth,'content-type':'application/json'},
   body:JSON.stringify({outDir:backupRoot}),
  })
  assert.equal(bkpRes.status,201)
  const bkp=await bkpRes.json()
  assert.equal(existsSync(join(bkp.path,'backup-manifest.json')),true)
  assert.equal(existsSync(join(bkp.path,'catalog.sqlite')),true)
  assert.equal(existsSync(join(bkp.path,'packages','pub-skill','1.0.0','skill.zip')),true)
  assert.equal(existsSync(join(bkp.path,'bootstrap','dsh-cc-bootstrap-0.3.5.tgz')),true)
  const snapDb=new DatabaseSync(join(bkp.path,'catalog.sqlite'),{readOnly:true})
  try{
   const count=snapDb.prepare('SELECT COUNT(*) AS n FROM versions').get().n
   assert.equal(count,1)
   const dlCount=snapDb.prepare('SELECT SUM(count) AS n FROM download_stats').get().n
   assert.equal(dlCount,3)
  }finally{
   snapDb.close()
  }

  // 6. Monotonic timestamp-floored revision & POST /api/admin/bump-revision for server migration
  const currentCatalog=await (await fetch(base+'/catalog.json')).json()
  assert.ok(currentCatalog.revision>=Math.floor(Date.now()/1000)-60)
  const badBump=await fetch(base+'/api/admin/bump-revision',{
   method:'POST',
   headers:{...auth,'content-type':'application/json'},
   body:JSON.stringify({minRevision:-5}),
  })
  assert.equal(badBump.status,400)
  const bumpDefault=await fetch(base+'/api/admin/bump-revision',{method:'POST',headers:auth})
  assert.equal(bumpDefault.status,200)
  const bumped1=await bumpDefault.json()
  assert.equal(bumped1.previousRevision,currentCatalog.revision)
  assert.ok(bumped1.revision>currentCatalog.revision)

  const targetRev=bumped1.revision+1000
  const bumpExplicit=await fetch(base+'/api/admin/bump-revision',{
   method:'POST',
   headers:{...auth,'content-type':'application/json'},
   body:JSON.stringify({minRevision:targetRev}),
  })
  assert.equal(bumpExplicit.status,200)
  const bumped2=await bumpExplicit.json()
  assert.equal(bumped2.revision,targetRev)
  const updatedCatalog=await (await fetch(base+'/catalog.json')).json()
  assert.equal(updatedCatalog.revision,targetRev)
  const versionsAfter=await (await fetch(base+'/api/admin/versions',{headers:auth})).json()
  assert.ok(versionsAfter.audit.some(entry=>entry.action==='bump-revision'&&entry.version===`rev-${targetRev}`))
 }finally{
  await new Promise(r=>server.close(r))
  store.close()
  rmSync(root,{recursive:true,force:true})
  rmSync(backupRoot,{recursive:true,force:true})
 }
})

test('一键下架能力原子下架全部已发布版本并校验组合引用',async()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-admin-delist-')),store=new Store(root),server=createAdmin({store,token})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const base='http://127.0.0.1:'+server.address().port
 const auth={authorization:'Bearer '+token,'content-type':'application/json'}
 try{
  for(const version of ['1.0.0','1.1.0']){
   const a=fixture('multi-skill',version)
   await fetch(base+'/api/admin/upload',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/zip'},body:a.upload})
   await fetch(base+'/api/admin/change',{method:'POST',headers:auth,body:JSON.stringify({id:'multi-skill',version,action:'publish'})})
  }
  const comp={id:'comp-bundle',type:'composite',name:'组合包',version:'1.0.0',description:'组合',dependencies:[{id:'multi-skill',version:'1.0.0'}],checks:[{type:'dependencies-ready'}],usage,trial:{prompt:'试用'}}
  await fetch(base+'/api/admin/upload',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/zip'},body:makeCapabilityZip(comp,new Map())})
  await fetch(base+'/api/admin/change',{method:'POST',headers:auth,body:JSON.stringify({id:'comp-bundle',version:'1.0.0',action:'publish'})})

  // 被已发布组合引用时拒绝一键下架并回滚（两个版本均保持 published）
  const blocked=await fetch(base+'/api/admin/delist-capability',{method:'POST',headers:auth,body:JSON.stringify({id:'multi-skill'})})
  assert.equal(blocked.status,400)
  assert.match((await blocked.json()).error,/组合能力/)
  const afterBlocked=await (await fetch(base+'/api/admin/versions',{headers:{authorization:'Bearer '+token}})).json()
  assert.deepEqual(afterBlocked.versions.filter(v=>v.id==='multi-skill').map(v=>v.state),['published','published'])

  // 下架组合后，一键下架全部已发布版本成功且从目录移除
  await fetch(base+'/api/admin/change',{method:'POST',headers:auth,body:JSON.stringify({id:'comp-bundle',version:'1.0.0',action:'delist'})})
  const ok=await fetch(base+'/api/admin/delist-capability',{method:'POST',headers:auth,body:JSON.stringify({id:'multi-skill'})})
  assert.equal(ok.status,200)
  const payload=await ok.json()
  assert.deepEqual(payload.delistedVersions,['1.0.0','1.1.0'])
  const cat=await (await fetch(base+'/catalog.json')).json()
  assert.equal(cat.items.length,0)
  const afterOk=await (await fetch(base+'/api/admin/versions',{headers:{authorization:'Bearer '+token}})).json()
  assert.deepEqual(afterOk.versions.filter(v=>v.id==='multi-skill').map(v=>v.state),['delisted','delisted'])
 }finally{
  await new Promise(r=>server.close(r))
  store.close()
  rmSync(root,{recursive:true,force:true})
 }
})

test('服务端配置 CAPABILITY_CENTER_CATALOG_URL 时动态注入引导包默认地址且不改磁盘原包',async()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-bootstrap-url-'))
 const pkgDir=join(root,'pkg')
 const dataDir=join(root,'data')
 mkdirSync(pkgDir,{recursive:true})
 const packBootstrap=(version,oldCatalogUrl)=>{
  const manifest={
   name:'dsh-cc-bootstrap',
   version,
   description:'bootstrap fixture',
   files:['package.json','cordis.patch.yml','index.js',...(oldCatalogUrl?['catalog-config.json']:[])],
   engines:{dsh:'>=0.2.1-rc.2'},
   dsh:{bundle:{patch:'./cordis.patch.yml'}},
  }
  writeFileSync(join(pkgDir,'package.json'),JSON.stringify(manifest))
  writeFileSync(join(pkgDir,'cordis.patch.yml'),'plugins: []\n')
  writeFileSync(join(pkgDir,'index.js'),'export const ok = true\n')
  if(oldCatalogUrl){
   writeFileSync(join(pkgDir,'catalog-config.json'),JSON.stringify({catalogUrl:oldCatalogUrl})+'\n')
  }else{
   rmSync(join(pkgDir,'catalog-config.json'),{force:true})
  }
  const [packed]=JSON.parse(execFileSync('npm',['pack','--ignore-scripts','--json','--pack-destination',root],{cwd:pkgDir,encoding:'utf8'}))
  return readFileSync(join(root,packed.filename))
 }
 try{
  const rawWithoutConfig=packBootstrap('1.0.0',null)
  const rawWithOldConfig=packBootstrap('1.1.0','http://old.example.invalid/')
  assert.throws(()=>new Store(dataDir,{catalogUrl:'not-a-valid-url'}),/服务器地址必须是完整/u)

  const store1=new Store(dataDir,{catalogUrl:'https://cap.intranet.example'})
  const server1=createAdmin({store:store1,token})
  await new Promise(r=>server1.listen(0,'127.0.0.1',r))
  const base1='http://127.0.0.1:'+server1.address().port
  let etag1
  try{
   const up1=await fetch(base1+'/api/admin/bootstrap?filename=dsh-cc-bootstrap-1.0.0.tgz',{
    method:'POST',headers:{authorization:'Bearer '+token},body:rawWithoutConfig,
   })
   assert.equal(up1.status,201)
   const up2=await fetch(base1+'/api/admin/bootstrap?filename=dsh-cc-bootstrap-1.1.0.tgz',{
    method:'POST',headers:{authorization:'Bearer '+token},body:rawWithOldConfig,
   })
   assert.equal(up2.status,201)

   // 磁盘原件保持未修改
   assert.deepEqual(readFileSync(join(dataDir,'bootstrap','dsh-cc-bootstrap-1.0.0.tgz')),rawWithoutConfig)
   assert.deepEqual(readFileSync(join(dataDir,'bootstrap','dsh-cc-bootstrap-1.1.0.tgz')),rawWithOldConfig)

   const index=await (await fetch(base1+'/bootstrap-index.json')).json()
   assert.equal(index.catalogUrl,'https://cap.intranet.example/')
   assert.equal(index.packages.length,2)

   // 最新版（覆盖原 catalog-config.json，不产生重复条目）
   const resLatest=await fetch(base1+'/bootstrap/dsh-cc-bootstrap.tgz')
   assert.equal(resLatest.status,200)
   etag1=resLatest.headers.get('etag')
   const latestBytes=Buffer.from(await resLatest.arrayBuffer())
   assert.equal(latestBytes.byteLength,index.packages[0].bytes)
   const latestEntries=parseTarGz(latestBytes)
   const latestConfigs=latestEntries.filter(e=>e.path.replace(/^\.\//u,'')==='package/catalog-config.json')
   assert.equal(latestConfigs.length,1)
   assert.deepEqual(JSON.parse(latestConfigs[0].body.toString('utf8')),{catalogUrl:'https://cap.intranet.example/'})
   assert.equal(latestEntries.some(e=>e.path.replace(/^\.\//u,'')==='package/package.json'),true)
   assert.equal(latestEntries.some(e=>e.path.replace(/^\.\//u,'')==='package/index.js'),true)

   // 旧版（原本无 catalog-config.json，动态补入）
   const resOld=await fetch(base1+'/bootstrap/dsh-cc-bootstrap-1.0.0.tgz')
   assert.equal(resOld.status,200)
   const oldBytes=Buffer.from(await resOld.arrayBuffer())
   assert.equal(oldBytes.byteLength,index.packages[1].bytes)
   const oldEntries=parseTarGz(oldBytes)
   const oldConfigs=oldEntries.filter(e=>e.path.replace(/^\.\//u,'')==='package/catalog-config.json')
   assert.equal(oldConfigs.length,1)
   assert.deepEqual(JSON.parse(oldConfigs[0].body.toString('utf8')),{catalogUrl:'https://cap.intranet.example/'})

   // 校验 HEAD / 304 / Range 206 在动态注入包上依然正常工作
   const headRes=await fetch(base1+'/bootstrap/dsh-cc-bootstrap.tgz',{method:'HEAD'})
   assert.equal(headRes.status,200)
   assert.equal(Number(headRes.headers.get('content-length')),latestBytes.byteLength)
   assert.equal((await fetch(base1+'/bootstrap/dsh-cc-bootstrap.tgz',{headers:{'if-none-match':etag1}})).status,304)
   const rangeRes=await fetch(base1+'/bootstrap/dsh-cc-bootstrap.tgz',{headers:{range:'bytes=0-15'}})
   assert.equal(rangeRes.status,206)
   assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()),latestBytes.subarray(0,16))
  }finally{
   await new Promise(r=>server1.close(r))
   store1.close()
  }

  // 以不同 CAPABILITY_CENTER_CATALOG_URL 启动独立 server.js 进程，验证环境变量生效、ETag 变化与启动日志
  const child=spawn(process.execPath,[new URL('../apps/admin/server.js',import.meta.url).pathname],{
   env:{
    ...process.env,
    CAPABILITY_CENTER_ADMIN_TOKEN:token,
    CAPABILITY_CENTER_ADMIN_DATA:dataDir,
    CAPABILITY_CENTER_ADMIN_HOST:'127.0.0.1',
    CAPABILITY_CENTER_ADMIN_PORT:'0',
    CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG:'1',
    CAPABILITY_CENTER_CATALOG_URL:'http://10.20.30.40:8780',
   },
   stdio:['ignore','pipe','pipe'],
  })
  let output=''
  try{
   const base2=await new Promise((resolveReady,rejectReady)=>{
    const timer=setTimeout(()=>rejectReady(new Error('server 启动超时:\n'+output)),15_000)
    child.stdout.on('data',chunk=>{
     output+=chunk.toString()
     const match=/Distribution URL: (http:\/\/\S+\/)/u.exec(output)
     if(match&&output.includes('能力中心插件包文件:')){clearTimeout(timer);resolveReady(match[1])}
    })
    child.stderr.on('data',chunk=>{output+=chunk.toString()})
    child.on('exit',code=>{clearTimeout(timer);rejectReady(new Error(`server 提前退出（${code}）:\n${output}`))})
   })
   assert.match(output,/终端能力中心地址: http:\/\/10\.20\.30\.40:8780\//u)
   assert.match(output,/能力中心插件包地址（最新版 v1\.1\.0）: http:\/\/10\.20\.30\.40:8780\/bootstrap\/dsh-cc-bootstrap\.tgz/u)
   const res2=await fetch(new URL('bootstrap/dsh-cc-bootstrap.tgz',base2))
   assert.equal(res2.status,200)
   assert.notEqual(res2.headers.get('etag'),etag1)
   const bytes2=Buffer.from(await res2.arrayBuffer())
   const cfg2=parseTarGz(bytes2).find(e=>e.path.replace(/^\.\//u,'')==='package/catalog-config.json')
   assert.deepEqual(JSON.parse(cfg2.body.toString('utf8')),{catalogUrl:'http://10.20.30.40:8780/'})
  }finally{
   child.kill('SIGTERM')
  }
 }finally{
  rmSync(root,{recursive:true,force:true})
 }
})

test('删除单版本、批量删除与整项能力删除：校验组合引用、清理文件统计遥测并允许重传',async()=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-admin-delete-all-')),store=new Store(root),server=createAdmin({store,token})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const base='http://127.0.0.1:'+server.address().port
 const auth={authorization:'Bearer '+token,'content-type':'application/json'}
 const uploadZip=bytes=>fetch(base+'/api/admin/upload',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/zip'},body:bytes})
 const changeState=(id,version,action)=>fetch(base+'/api/admin/change',{method:'POST',headers:auth,body:JSON.stringify({id,version,action})})
 const postJson=(path,body)=>fetch(base+path,{method:'POST',headers:auth,body:JSON.stringify(body)})
 try{
  // 1. 删除已发布版本：目录回退到剩余已发布版本、修订号递增、清理磁盘与下载统计、可重新上传同版本
  const v100=fixture('clean-skill','1.0.0')
  const v110=fixture('clean-skill','1.1.0')
  const v120=fixture('clean-skill','1.2.0')
  const v130=fixture('clean-skill','1.3.0')
  assert.equal((await uploadZip(v100.upload)).status,201)
  assert.equal((await uploadZip(v110.upload)).status,201)
  assert.equal((await uploadZip(v120.upload)).status,201)
  assert.equal((await uploadZip(v130.upload)).status,201)
  assert.equal((await changeState('clean-skill','1.0.0','publish')).status,200)
  assert.equal((await changeState('clean-skill','1.1.0','publish')).status,200)
  assert.equal((await changeState('clean-skill','1.2.0','publish')).status,200)
  assert.equal((await changeState('clean-skill','1.2.0','delist')).status,200)
  assert.equal((await changeState('clean-skill','1.2.0','revoke')).status,200)

  // 下载一次 1.1.0 记录统计
  assert.equal((await fetch(base+'/packages/clean-skill/1.1.0/skill.zip')).status,200)
  assert.equal((await (await fetch(base+'/download-stats.json')).json()).byCapability['clean-skill'],1)

  const revBefore=store.currentRevision()
  // 校验权限
  assert.equal((await fetch(base+'/api/admin/delete-version',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'clean-skill',version:'1.1.0'})})).status,401)
  // 删除已发布的 1.1.0
  const delPubRes=await postJson('/api/admin/delete-version',{id:'clean-skill',version:'1.1.0'})
  assert.equal(delPubRes.status,200)
  const delPub=await delPubRes.json()
  assert.deepEqual(delPub,{id:'clean-skill',deletedVersions:['1.1.0'],remainingVersions:3,deletedCapability:false})
  assert.ok(store.currentRevision()>revBefore)
  assert.equal((await fetch(base+'/packages/clean-skill/1.1.0/skill.zip')).status,404)
  assert.equal(existsSync(join(root,'packages','clean-skill','1.1.0')),false)
  assert.equal(existsSync(join(root,'uploads','clean-skill','1.1.0')),false)
  assert.equal((await (await fetch(base+'/download-stats.json')).json()).byCapability['clean-skill'],undefined)
  assert.equal(store.downloadStats().byVersion.some(r=>r.id==='clean-skill'&&r.version==='1.1.0'),false)
  const catAfterDel110=await (await fetch(base+'/catalog.json')).json()
  assert.equal(catAfterDel110.items.find(i=>i.id==='clean-skill')?.version,'1.0.0')
  assert.equal(store.verifyIntegrity().ok,true)
  assert.ok(store.auditList().some(entry=>entry.action==='delete-version'&&entry.id==='clean-skill'&&entry.version==='1.1.0'))

  // 重新上传不同内容的 1.1.0 应该成功
  const v110NewBody=zipFiles(new Map([['clean-skill/SKILL.md',Buffer.from('---\nname: clean-skill\ndescription: 修复版\n---\nfixed 1.1.0')]]))
  const v110NewItem={...desc('clean-skill','1.1.0'),name:'修复版',artifact:ref('payload/skill.zip',v110NewBody)}
  const v110NewUpload=makeCapabilityZip(v110NewItem,new Map([[v110NewItem.artifact.path,v110NewBody]]))
  assert.equal((await uploadZip(v110NewUpload)).status,201)
  assert.equal((await changeState('clean-skill','1.1.0','publish')).status,200)
  assert.deepEqual(Buffer.from(await (await fetch(base+'/packages/clean-skill/1.1.0/skill.zip')).arrayBuffer()),v110NewBody)

  // 2. 组合引用保护：测试 dependency-version-mismatch（保留其他版本）和 missing-dependency（删整项能力）
  const combo={...desc('del-combo','1.0.0'),type:'composite',checks:[{type:'dependencies-ready'}],dependencies:[{id:'clean-skill',version:'1.0.0'}]}
  assert.equal((await uploadZip(makeCapabilityZip(combo,new Map()))).status,201)
  assert.equal((await changeState('del-combo','1.0.0','publish')).status,200)

  const blockedVer=await postJson('/api/admin/delete-version',{id:'clean-skill',version:'1.0.0'})
  assert.equal(blockedVer.status,400)
  assert.match((await blockedVer.json()).error,/组合能力/u)
  assert.equal(existsSync(join(root,'packages','clean-skill','1.0.0','skill.zip')),true)
  assert.equal(store.list().some(v=>v.id==='clean-skill'&&v.version==='1.0.0'),true)

  const blockedCap=await postJson('/api/admin/delete-capability',{id:'clean-skill'})
  assert.equal(blockedCap.status,400)
  assert.match((await blockedCap.json()).error,/组合能力/u)
  assert.equal(store.list().filter(v=>v.id==='clean-skill').length,4)

  // 删除组合能力本身后再批量删除 clean-skill 的 revoked (1.2.0) + draft (1.3.0) + published (1.1.0)
  assert.equal((await postJson('/api/admin/delete-capability',{id:'del-combo'})).status,200)
  const catBeforeBatch=await (await fetch(base+'/catalog.json')).json()
  assert.equal(catBeforeBatch.revocations.some(r=>r.id==='clean-skill'&&r.version==='1.2.0'),true)

  const batchRes=await postJson('/api/admin/delete-versions',{id:'clean-skill',versions:['1.2.0','1.3.0','1.1.0']})
  assert.equal(batchRes.status,200)
  assert.deepEqual(await batchRes.json(),{id:'clean-skill',deletedVersions:['1.2.0','1.3.0','1.1.0'],remainingVersions:1,deletedCapability:false})
  const catAfterBatch=await (await fetch(base+'/catalog.json')).json()
  assert.equal(catAfterBatch.revocations.some(r=>r.id==='clean-skill'&&r.version==='1.2.0'),false)
  assert.equal(catAfterBatch.items.find(i=>i.id==='clean-skill')?.version,'1.0.0')
  assert.equal(existsSync(join(root,'packages','clean-skill','1.2.0')),false)
  assert.equal(existsSync(join(root,'packages','clean-skill','1.3.0')),false)
  assert.equal(existsSync(join(root,'packages','clean-skill','1.1.0')),false)
  assert.equal(existsSync(join(root,'packages','clean-skill','1.0.0')),true)

  // 参数校验
  assert.equal((await postJson('/api/admin/delete-versions',{id:'clean-skill',versions:[]})).status,400)
  assert.equal((await postJson('/api/admin/delete-versions',{id:'clean-skill',versions:['9.9.9']})).status,400)

  // 3. 整项能力删除：清理剩余版本、目录、download_stats 以及全部遥测记录，但保留 delete-capability 审计
  const today=new Date().toISOString().slice(0,10)
  const terminalId='11111111-1111-4111-8111-111111111111'
  store.recordTelemetryReport({
   schemaVersion:1,
   terminalId,
   seq:1,
   env:{platform:'darwin',arch:'arm64',dsh:'0.2.2-rc.3',core:'1.0.6',bootstrap:'1.0.6'},
   state:{items:[{id:'clean-skill',version:'1.0.0',enabled:true,health:'ready'}]},
   usage:[{date:today,id:'clean-skill',version:'1.0.0',calls:3,errors:0,sessions:1}],
   failures:[{at:new Date().toISOString(),id:'clean-skill',version:'1.0.0',action:'install',code:'TEST_ERR'}],
  })
  assert.equal((await fetch(base+'/packages/clean-skill/1.0.0/skill.zip')).status,200)
  assert.equal(store.telemetryCapabilities().byCapability['clean-skill']?.installedTerminals,1)

  const delCapRes=await postJson('/api/admin/delete-capability',{id:'clean-skill'})
  assert.equal(delCapRes.status,200)
  assert.deepEqual(await delCapRes.json(),{id:'clean-skill',deletedVersions:['1.0.0'],remainingVersions:0,deletedCapability:true})
  assert.equal(existsSync(join(root,'packages','clean-skill')),false)
  assert.equal(existsSync(join(root,'uploads','clean-skill')),false)
  assert.equal(store.list().some(v=>v.id==='clean-skill'),false)
  assert.equal(store.telemetryCapabilities().byCapability['clean-skill'],undefined)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM terminal_items WHERE item_id=?').get('clean-skill').c,0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM usage_daily WHERE item_id=?').get('clean-skill').c,0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM terminal_failures WHERE item_id=?').get('clean-skill').c,0)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM download_stats WHERE id=?').get('clean-skill').c,0)
  assert.ok(store.auditList().some(entry=>entry.action==='delete-capability'&&entry.id==='clean-skill'&&entry.version==='1.0.0'))
  assert.equal(store.verifyIntegrity().ok,true)

  // 4. 删除已发布核心版本：从 core-release-index.json 移除且下载返回 404
  const m={name:'dsh-cc-core',version:'9.0.0',schemaVersion:1,protocolVersion:1,entry:'engine/index.js',compatibility:{dsh:'0.2.1-rc.2',os:['darwin'],arch:['arm64']}}
  const coreZip=zipFiles(new Map([['manifest.json',Buffer.from(JSON.stringify(m))],['package.json',Buffer.from('{"type":"module"}')],['engine/index.js',Buffer.from('export {}')],['page/index.html',Buffer.from('<html></html>')]]))
  const coreItem={id:m.name,version:m.version,type:'core',artifact:ref('payload/core.zip',coreZip)}
  assert.equal((await uploadZip(makeCapabilityZip(coreItem,new Map([[coreItem.artifact.path,coreZip]])))).status,201)
  assert.equal((await changeState('dsh-cc-core','9.0.0','publish')).status,200)
  assert.equal((await (await fetch(base+'/core-release-index.json')).json()).releases.length,1)
  assert.equal((await fetch(base+'/core/dsh-cc-core-9.0.0.zip')).status,200)
  assert.equal((await postJson('/api/admin/delete-version',{id:'dsh-cc-core',version:'9.0.0'})).status,200)
  assert.equal((await (await fetch(base+'/core-release-index.json')).json()).releases.length,0)
  assert.equal((await fetch(base+'/core/dsh-cc-core-9.0.0.zip')).status,404)
  assert.equal(existsSync(join(root,'packages','dsh-cc-core')),false)
 }finally{
  await new Promise(r=>server.close(r))
  store.close()
  rmSync(root,{recursive:true,force:true})
 }
})
