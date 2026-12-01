import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonical, sha256, signedCatalog, ID, VERSION } from '../../packages/protocol/index.js'
import { validateCatalog } from '../../apps/dsh-plugin/core/lib/manifest.js'
import { validateGraph } from '../../apps/dsh-plugin/core/lib/graph.js'
import { compareVersions } from '../../apps/dsh-plugin/core/lib/semver.js'

const primaryFilename = { plugin: 'plugin.tgz', skill: 'skill.zip', core: 'core.zip' }
// 平台包：终端首次安装用的原生 npm TGZ，不进入能力目录，单独走只读路由。
const PLATFORM_PACKAGE = /^dsh-cc-bootstrap-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/u
const artifactRefs = item => [item.artifact, ...(item.runtime?.assets ?? [])].filter(Boolean)
const releaseArtifactPath = /^packages\/([a-z0-9][a-z0-9-]{0,63})\/([^/]+)\//

function checkStorageName(name) {
  if (name.length > 240 || name.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(name)) {
    throw new Error('能力 ID、版本或资源名不能用作存储路径')
  }
}

function writeReleaseFile(path, bytes) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = join(dirname(path), randomUUID() + '.tmp')
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export class Store {
  constructor(root,{privateKey}={}) {
    this.root=root; this.privateKey=privateKey
    mkdirSync(join(root,'packages'),{recursive:true})
    mkdirSync(join(root,'uploads'),{recursive:true})
    mkdirSync(join(root,'bootstrap'),{recursive:true})
    this.db=new DatabaseSync(join(root,'catalog.sqlite'))
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS versions(id TEXT, version TEXT, item TEXT NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL, first_published TEXT, published TEXT, PRIMARY KEY(id,version)); CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL); CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT OR IGNORE INTO meta VALUES('revision',0); CREATE TABLE IF NOT EXISTS upload_receipts(id TEXT NOT NULL, version TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(id,version));")
  }
  close(){this.db.close()}
  transaction(fn){
    this.db.exec('BEGIN IMMEDIATE')
    try{const out=fn();this.db.exec('COMMIT');return out}catch(e){this.db.exec('ROLLBACK');throw e}
  }
  audit(action,id,version){this.db.prepare('INSERT INTO audit(at,action,id,version) VALUES(?,?,?,?)').run(new Date().toISOString(),action,id,version)}
  stage({item,body,blobs=[],upload}){
    if(item.type!=='core')validateCatalog({schemaVersion:2,items:[item]},'https://catalog.invalid/')
    if(!['plugin','skill','composite','core'].includes(item.type))throw new Error('不支持的制品类型')
    if (!ID.test(item.id) || !VERSION.test(item.version)) throw new Error('无效能力身份')
    const release = item.id + '/' + item.version
    const files = new Map()
    const stored = structuredClone(item)
    if (upload) files.set('uploads/' + release + '/source.zip', upload)
    const addArtifact = (source, target, name, bytes) => {
      const extension = name.split('.').at(-1)
      if (!bytes || source.sha256 !== sha256(bytes) || source.bytes !== bytes.length ||
          !source.path.startsWith('payload/') || !source.path.endsWith('.' + extension)) {
        throw new Error('制品摘要或路径错误')
      }
      target.path = 'packages/' + release + '/' + name
      files.set(target.path, bytes)
    }
    if (item.artifact) addArtifact(item.artifact, stored.artifact, primaryFilename[item.type], body)
    for (const [index, asset] of (item.runtime?.assets ?? []).entries()) {
      const extension = asset.format === 'zip' ? 'zip' : 'bin'
      addArtifact(asset, stored.runtime.assets[index], 'assets/' + asset.name + '.' + extension,
        blobs.find(blob => blob.path === asset.path)?.body)
    }
    return this.transaction(()=>{
      const previous=this.db.prepare('SELECT * FROM versions WHERE id=? AND version=?').get(item.id,item.version)
      if(previous){
        if (canonical(JSON.parse(previous.item)) !== canonical(stored)) throw new Error('已登记版本不可覆盖')
        return {id:item.id,version:item.version,state:previous.state}
      }
      for (const name of [item.id, item.version, ...(item.runtime?.assets ?? []).map(asset => asset.name)]) {
        checkStorageName(name)
      }
      if (this.db.prepare('SELECT 1 FROM versions WHERE id=? AND version=? COLLATE NOCASE').get(item.id, item.version)) {
        throw new Error('版本号与已有版本仅大小写不同')
      }
      const known=this.db.prepare('SELECT item FROM versions WHERE id=? LIMIT 1').get(item.id)
      if(known&&(JSON.parse(known.item).type!==item.type||JSON.parse(known.item).install?.packageName!==item.install?.packageName))throw new Error('能力 ID 已绑定其他实现')
      const all=this.db.prepare('SELECT item FROM versions WHERE id<>?').all(item.id)
      if(item.type==='plugin'&&all.some(row=>JSON.parse(row.item).install?.packageName===item.install.packageName))throw new Error('npm 包已绑定其他能力')
      for (const [path, bytes] of files) writeReleaseFile(join(this.root, path), bytes)
      this.db.prepare('INSERT INTO versions VALUES(?,?,?,?,?,NULL,NULL)').run(item.id,item.version,JSON.stringify(stored),'draft',new Date().toISOString())
      if(upload)this.db.prepare('INSERT INTO upload_receipts VALUES(?,?,?,?)').run(item.id,item.version,sha256(upload),upload.length)
      this.audit('stage',item.id,item.version)
      return {id:item.id,version:item.version,state:'draft'}
    })
  }
  change(id,version,action){
    return this.transaction(()=>{
      const row=this.db.prepare('SELECT * FROM versions WHERE id=? AND version=?').get(id,version)
      if(!row)throw new Error('未知版本')
      const allowed={publish:['draft','delisted'],delist:['published'],revoke:['published','delisted']}[action]
      if(!allowed?.includes(row.state))throw new Error('非法发布状态转换')
      const state={publish:'published',delist:'delisted',revoke:'revoked'}[action]
      const now=new Date().toISOString()
      const first=this.db.prepare('SELECT MIN(first_published) AS first FROM versions WHERE id=?').get(id).first
      if(action==='publish'){
        const item=JSON.parse(row.item)
        for(const a of [item.artifact,...(item.runtime?.assets??[])].filter(Boolean))if(sha256(readFileSync(join(this.root,a.path)))!==a.sha256)throw new Error('制品丢失或损坏')
        this.db.prepare('UPDATE versions SET state=?,first_published=?,published=? WHERE id=? AND version=?').run(state,first??now,now,id,version)
      }else this.db.prepare('UPDATE versions SET state=? WHERE id=? AND version=?').run(state,id,version)
      this.db.prepare("UPDATE meta SET value=value+1 WHERE key='revision'").run()
      this.catalog() // Validate resulting public snapshot before transaction commit.
      this.audit(action,id,version)
      return {id,version,state}
    })
  }
  list(){return this.db.prepare('SELECT versions.*,upload_receipts.sha256 AS upload_sha256,upload_receipts.bytes AS upload_bytes FROM versions LEFT JOIN upload_receipts USING(id,version) ORDER BY created DESC').all().map(row=>({...row,item:JSON.parse(row.item)}))}
  auditList(){return this.db.prepare('SELECT * FROM audit ORDER BY seq DESC LIMIT 200').all()}
  catalog(){
    const rows=this.db.prepare("SELECT * FROM versions WHERE state='published'").all()
    const all=rows.map(row=>({...JSON.parse(row.item),firstPublishedAt:row.first_published,publishedAt:row.published})).filter(item=>item.type!=='core')
    const latest=new Map()
    for(const item of all)if(!latest.has(item.id)||compareVersions(item.version,latest.get(item.id).version)>0)latest.set(item.id,item)
    const items=[...latest.values()].sort((a,b)=>a.id.localeCompare(b.id))
    validateGraph(validateCatalog({schemaVersion:2,items,versions:all},'https://catalog.invalid/'))
    return signedCatalog({schemaVersion:2,name:'内网能力目录',generatedFor:'dsh-v0.2.1-rc.2',revision:this.db.prepare("SELECT value FROM meta WHERE key='revision'").get().value,items,versions:all.sort((a,b)=>a.id.localeCompare(b.id)||compareVersions(b.version,a.version)),revocations:this.db.prepare("SELECT id,version FROM versions WHERE state='revoked' ORDER BY id,version").all()},this.privateKey)
  }
  coreIndex(){
    const releases=this.list().filter(r=>r.state==='published'&&r.item.type==='core').map(({item})=>({version:item.version,archive:'core/dsh-cc-core-'+item.version+'.zip',sha256:item.artifact.sha256,bytes:item.artifact.bytes,compatibility:item.compatibility})).sort((a,b)=>compareVersions(b.version,a.version))
    return signedCatalog({schemaVersion:1,protocolVersion:1,releases},this.privateKey)
  }
  coreArtifact(path){
    const release=this.coreIndex().releases.find(v=>'/'+v.archive===path)
    if (!release) return undefined
    const {item} = this.db.prepare('SELECT item FROM versions WHERE id=? AND version=?').get('dsh-cc-core', release.version)
    return this.readArtifact(JSON.parse(item).artifact)
  }
  artifact(path){
    const match = releaseArtifactPath.exec(path)
    if (!match || !VERSION.test(match[2])) return undefined
    const row = this.db.prepare(
      "SELECT item FROM versions WHERE id=? AND version=? AND published IS NOT NULL AND state != 'revoked'",
    ).get(match[1], match[2])
    if (!row) return undefined
    const ref = artifactRefs(JSON.parse(row.item)).find(ref => ref.path === path)
    return ref ? this.readArtifact(ref) : undefined
  }
  readArtifact(ref){
    const bytes=readFileSync(join(this.root,ref.path))
    if(sha256(bytes)!==ref.sha256)throw new Error('制品摘要错误')
    return bytes
  }
  // 平台包不进入能力目录：终端首次安装引导插件时按版本直接下载。
  platformPackages(){
    let names=[]
    try{names=readdirSync(join(this.root,'bootstrap'))}catch{return []}
    return names
      .map(name=>{
        const match=PLATFORM_PACKAGE.exec(name)
        if(!match)return null
        const path=join(this.root,'bootstrap',name)
        const stats=statSync(path)
        if(!stats.isFile())return null
        return {name,version:match[1],bytes:stats.size,modified:stats.mtime.toISOString()}
      })
      .filter(Boolean)
      .sort((a,b)=>compareVersions(b.version,a.version))
  }
  platformPackage(name){
    if(!PLATFORM_PACKAGE.test(name))return undefined
    const path=join(this.root,'bootstrap',name)
    try{
      const stats=statSync(path)
      if(!stats.isFile())return undefined
      return readFileSync(path)
    }catch{return undefined}
  }
}
