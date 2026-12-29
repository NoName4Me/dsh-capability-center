import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonical, sha256, signedCatalog, ID, VERSION } from '../../packages/protocol/index.js'
import { patchTarGzFiles } from '../../packages/protocol/archive.js'
import { readNpmManifest } from '../../packages/publisher/index.js'
import { normalizeServerUrl, validateCatalog } from '../../packages/protocol/manifest.js'
import { validateGraph } from '../../packages/protocol/graph.js'
import { compareVersions } from '../../packages/protocol/semver.js'

const primaryFilename = { plugin: 'plugin.tgz', skill: 'skill.zip', core: 'core.zip' }
// 平台包：终端首次安装用的原生 npm TGZ，不进入能力目录，单独走只读路由。
const PLATFORM_PACKAGE = /^dsh-cc-bootstrap-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/u
const MAX_BOOTSTRAP_BYTES = 64 * 1024 * 1024
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u
const TELEMETRY_USAGE_RETENTION_DAYS = 100
const TELEMETRY_FAILURE_RETENTION_DAYS = 100
const TELEMETRY_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
const TELEMETRY_MAX_ITEMS = 200
const TELEMETRY_MAX_USAGE = 500
const TELEMETRY_MAX_FAILURES = 50
const PLATFORM_DOWNLOAD_IDS = new Set(['dsh-cc-bootstrap', 'dsh-cc-core'])
export const DEFAULT_SCENARIO_PRESETS = ['文档办公', '信息检索', '图像识字', '数据处理', '效率工具']
const artifactRefs = item => [item.artifact, ...(item.runtime?.assets ?? [])].filter(Boolean)
const releaseArtifactPath = /^packages\/([a-z0-9][a-z0-9-]{0,63})\/([^/]+)\//

function normalizeScenarioList(list, { max = 20, label = '业务场景标签' } = {}) {
  if (!Array.isArray(list)) throw new Error(`${label}必须是数组`)
  const result = []
  const seen = new Set()
  for (const raw of list) {
    if (typeof raw !== 'string') throw new Error(`${label}只能包含文本`)
    const tag = raw.trim()
    if (!tag) continue
    if (tag.length > 24) throw new Error(`${label}单个标签不能超过 24 个字符`)
    if (seen.has(tag)) continue
    seen.add(tag)
    result.push(tag)
    if (result.length > max) throw new Error(`${label}最多配置 ${max} 个`)
  }
  return result
}

function normalizeLlmBaseUrl(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('大模型接口地址格式无效，请填写完整的 http:// 或 https:// 地址')
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('大模型接口地址仅支持 http 或 https 协议')
  }
  return parsed.toString().replace(/\/+$/u, '')
}

function maskApiKey(key) {
  if (typeof key !== 'string' || key.length === 0) return ''
  if (key.length <= 8) return '****'
  return `${key.slice(0, 4)}****${key.slice(-4)}`
}

function boundedString(value, maxLen = 64, fallback = 'unknown') {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed === '' ? fallback : trimmed.slice(0, maxLen)
}

function dateDaysAgo(days, now = Date.now()) {
  const d = new Date(now - days * 86_400_000)
  return d.toISOString().slice(0, 10)
}

function isoDaysAgo(days, now = Date.now()) {
  return new Date(now - days * 86_400_000).toISOString()
}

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
  constructor(root,{privateKey,catalogUrl}={}) {
    this.root=root; this.privateKey=privateKey
    const trimmedUrl=typeof catalogUrl==='string'?catalogUrl.trim():''
    this._envCatalogUrl=trimmedUrl?normalizeServerUrl(trimmedUrl):undefined
    this._bootstrapCache=new Map()
    mkdirSync(join(root,'packages'),{recursive:true})
    mkdirSync(join(root,'uploads'),{recursive:true})
    mkdirSync(join(root,'bootstrap'),{recursive:true})
    this.db=new DatabaseSync(join(root,'catalog.sqlite'))
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS versions(id TEXT, version TEXT, item TEXT NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL, first_published TEXT, published TEXT, PRIMARY KEY(id,version)); CREATE INDEX IF NOT EXISTS idx_versions_state ON versions(state); CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL); CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT OR IGNORE INTO meta VALUES('revision',0); CREATE TABLE IF NOT EXISTS upload_receipts(id TEXT NOT NULL, version TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(id,version)); CREATE TABLE IF NOT EXISTS download_stats(id TEXT NOT NULL, version TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, last_at TEXT NOT NULL, PRIMARY KEY(id,version)); CREATE TABLE IF NOT EXISTS terminals(id TEXT PRIMARY KEY, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL, dsh TEXT NOT NULL, core TEXT NOT NULL, bootstrap TEXT NOT NULL, recovery_required INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0); CREATE INDEX IF NOT EXISTS idx_terminals_last_seen ON terminals(last_seen); CREATE TABLE IF NOT EXISTS terminal_items(terminal_id TEXT NOT NULL, item_id TEXT NOT NULL, version TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, health TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY(terminal_id, item_id)); CREATE INDEX IF NOT EXISTS idx_terminal_items_item ON terminal_items(item_id, version); CREATE TABLE IF NOT EXISTS usage_daily(terminal_id TEXT NOT NULL, date TEXT NOT NULL, item_id TEXT NOT NULL, version TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, sessions INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(terminal_id, date, item_id, version)); CREATE INDEX IF NOT EXISTS idx_usage_daily_item_date ON usage_daily(item_id, date); CREATE INDEX IF NOT EXISTS idx_usage_daily_date ON usage_daily(date); CREATE TABLE IF NOT EXISTS terminal_failures(terminal_id TEXT NOT NULL, at TEXT NOT NULL, item_id TEXT NOT NULL, version TEXT NOT NULL, action TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY(terminal_id, at, item_id, action)); CREATE INDEX IF NOT EXISTS idx_terminal_failures_at ON terminal_failures(at); CREATE INDEX IF NOT EXISTS idx_terminal_failures_item ON terminal_failures(item_id, at); CREATE TABLE IF NOT EXISTS admin_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated TEXT NOT NULL); CREATE TABLE IF NOT EXISTS capability_overrides(id TEXT PRIMARY KEY, scenarios TEXT, trial_enabled INTEGER, trial_prompt TEXT, updated TEXT NOT NULL);")
    this._lastTelemetryPruneAt = 0
    this._cache = {
      revision: -1,
      catalog: null,
      catalogBytes: null,
      catalogEtag: null,
      coreIndex: null,
      coreIndexBytes: null,
      coreIndexEtag: null,
      downloadStatsBytes: null,
      downloadStatsEtag: null,
    }
  }
  close(){
    try { this.db.exec('PRAGMA wal_checkpoint(PASSIVE)') } catch { /* Best-effort WAL checkpoint on shutdown. */ }
    this.db.close()
  }
  currentRevision(){
    return this.db.prepare("SELECT value FROM meta WHERE key='revision'").get()?.value ?? 0
  }
  nextRevisionValue(minRevision = 0){
    const current = this.currentRevision()
    const nowSec = Math.floor(Date.now() / 1000)
    return Math.max(current + 1, nowSec, minRevision)
  }
  bumpRevision(minRevision){
    let min = 0
    if (minRevision !== undefined && minRevision !== null) {
      if (!Number.isSafeInteger(minRevision) || minRevision <= 0 || minRevision > Number.MAX_SAFE_INTEGER - 1_000_000) {
        throw new Error('目标修订号必须是有效正整数')
      }
      min = minRevision
    }
    return this.transaction(()=>{
      const previousRevision = this.currentRevision()
      const next = this.nextRevisionValue(min)
      this.db.prepare("UPDATE meta SET value=? WHERE key='revision'").run(next)
      this.audit('bump-revision', 'system', `rev-${next}`)
      this.invalidateCache()
      return { previousRevision, revision: next }
    })
  }
  invalidateCache(){
    this._cache.revision = -1
    this._cache.catalog = null
    this._cache.catalogBytes = null
    this._cache.catalogEtag = null
    this._cache.coreIndex = null
    this._cache.coreIndexBytes = null
    this._cache.coreIndexEtag = null
  }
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
        if (canonical(JSON.parse(previous.item)) !== canonical(stored)) throw new Error('已登记版本不可覆盖，请递增版本号后重新打包上传')
        return {id:item.id,version:item.version,state:previous.state,alreadyExists:true}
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
      const nextRevision = this.nextRevisionValue()
      this.db.prepare("UPDATE meta SET value=? WHERE key='revision'").run(nextRevision)
      try {
        this.catalog() // Validate resulting public snapshot before transaction commit.
      } catch (err) {
        if (action !== 'publish' && String(err?.message ?? '').includes('依赖的')) {
          throw new Error(`无法${action === 'revoke' ? '安全撤回' : '下架'}：仍有已发布的组合能力引用 ${id}@${version}（${err.message}），请先下架对应组合能力`)
        }
        throw err
      }
      this.audit(action,id,version)
      this.invalidateCache()
      return {id,version,state}
    })
  }
  delistCapability(id){
    if(typeof id!=='string'||!ID.test(id))throw new Error('无效能力 ID')
    return this.transaction(()=>{
      const rows=this.db.prepare("SELECT version FROM versions WHERE id=? AND state='published' ORDER BY version").all(id)
      if(!rows.length)throw new Error('该能力当前没有已发布版本')
      this.db.prepare("UPDATE versions SET state='delisted' WHERE id=? AND state='published'").run(id)
      const nextRevision = this.nextRevisionValue()
      this.db.prepare("UPDATE meta SET value=? WHERE key='revision'").run(nextRevision)
      try {
        this.catalog()
      } catch (err) {
        if (String(err?.message ?? '').includes('依赖的')) {
          throw new Error(`无法下架：仍有已发布的组合能力引用 ${id}（${err.message}），请先下架对应组合能力`)
        }
        throw err
      }
      for (const row of rows) this.audit('delist', id, row.version)
      this.invalidateCache()
      return { id, state: 'delisted', delistedVersions: rows.map(row => row.version) }
    })
  }
  _cleanupReleaseDirs(id,versions){
    for(const version of versions){
      for(const rootName of ['packages','uploads']){
        rmSync(join(this.root,rootName,id,version),{recursive:true,force:true})
      }
    }
    for(const rootName of ['packages','uploads']){
      const parentDir=join(this.root,rootName,id)
      try{if(readdirSync(parentDir).length===0)rmSync(parentDir,{recursive:true,force:true})}catch{/* Ignore */}
    }
  }
  _deleteVersionsInTx(id,selectRows,auditAction){
    if(typeof id!=='string'||!ID.test(id))throw new Error('无效能力 ID')
    const result=this.transaction(()=>{
      const rows=selectRows()
      const affectsPublic=rows.some(row=>row.state==='published'||row.state==='revoked')
      const delVersion=this.db.prepare('DELETE FROM versions WHERE id=? AND version=?')
      const delReceipt=this.db.prepare('DELETE FROM upload_receipts WHERE id=? AND version=?')
      const delDownload=this.db.prepare('DELETE FROM download_stats WHERE id=? AND version=?')
      const delTerminalItem=this.db.prepare('DELETE FROM terminal_items WHERE item_id=? AND version=?')
      const delUsage=this.db.prepare('DELETE FROM usage_daily WHERE item_id=? AND version=?')
      const delFailure=this.db.prepare('DELETE FROM terminal_failures WHERE item_id=? AND version=?')
      for(const row of rows){
        delVersion.run(id,row.version)
        delReceipt.run(id,row.version)
        delDownload.run(id,row.version)
        delTerminalItem.run(id,row.version)
        delUsage.run(id,row.version)
        delFailure.run(id,row.version)
      }
      const remaining=Number(this.db.prepare('SELECT COUNT(*) AS c FROM versions WHERE id=?').get(id)?.c??0)
      if(remaining===0){
        this.db.prepare('DELETE FROM download_stats WHERE id=?').run(id)
        this.db.prepare('DELETE FROM terminal_items WHERE item_id=?').run(id)
        this.db.prepare('DELETE FROM usage_daily WHERE item_id=?').run(id)
        this.db.prepare('DELETE FROM terminal_failures WHERE item_id=?').run(id)
        this.db.prepare('DELETE FROM capability_overrides WHERE id=?').run(id)
      }
      if(affectsPublic){
        const nextRevision=this.nextRevisionValue()
        this.db.prepare("UPDATE meta SET value=? WHERE key='revision'").run(nextRevision)
        try{
          this.catalog()
        }catch(err){
          if(err?.code==='missing-dependency'||err?.code==='dependency-version-mismatch'||String(err?.message??'').includes('依赖')){
            throw new Error(`无法删除：仍有已发布的组合能力引用 ${id}（${err.message}），请先下架或删除对应组合能力`)
          }
          throw err
        }
      }
      for(const row of rows)this.audit(auditAction,id,row.version)
      if(affectsPublic)this.invalidateCache()
      return {
        id,
        deletedVersions:rows.map(row=>row.version),
        remainingVersions:remaining,
        deletedCapability:remaining===0,
      }
    })
    this._cache.downloadStatsBytes=null
    this._cache.downloadStatsEtag=null
    this._cleanupReleaseDirs(id,result.deletedVersions)
    return result
  }
  deleteVersion(id,version){
    if(typeof version!=='string')throw new Error('缺少要删除的版本号')
    return this.deleteVersions(id,[version])
  }
  deleteVersions(id,versions){
    if(!Array.isArray(versions))throw new Error('缺少要删除的版本号')
    const unique=[...new Set(versions)]
    if(unique.length===0)throw new Error('缺少要删除的版本号')
    if(unique.length>200)throw new Error('单次最多删除 200 个版本')
    for(const version of unique){
      if(typeof version!=='string'||!VERSION.test(version))throw new Error('无效版本号')
    }
    return this._deleteVersionsInTx(id,()=>{
      const select=this.db.prepare('SELECT id,version,state FROM versions WHERE id=? AND version=?')
      const rows=[]
      for(const version of unique){
        const row=select.get(id,version)
        if(!row)throw new Error(unique.length===1?'未知版本':'包含未知版本，无法删除')
        rows.push(row)
      }
      return rows
    },'delete-version')
  }
  deleteCapability(id){
    return this._deleteVersionsInTx(id,()=>{
      const rows=this.db.prepare('SELECT id,version,state FROM versions WHERE id=? ORDER BY version').all(id)
      if(!rows.length)throw new Error('未找到该能力记录')
      return rows
    },'delete-capability')
  }
  deleteDraft(id,version){
    if(typeof id!=='string'||typeof version!=='string')throw new Error('缺少能力 ID 或版本号')
    const removed = this.transaction(()=>{
      const row=this.db.prepare('SELECT * FROM versions WHERE id=? AND version=?').get(id,version)
      if(!row)throw new Error('未知版本')
      if(row.state!=='draft'||row.first_published!==null)throw new Error('仅允许删除从未发布过的草稿版本')
      this.db.prepare('DELETE FROM versions WHERE id=? AND version=?').run(id,version)
      this.db.prepare('DELETE FROM upload_receipts WHERE id=? AND version=?').run(id,version)
      this.audit('delete-draft',id,version)
      return {id,version,deleted:true}
    })
    this._cleanupReleaseDirs(id,[version])
    return removed
  }
  savePlatformPackage(filename,bytes){
    const match=PLATFORM_PACKAGE.exec(String(filename??''))
    if(!match)throw new Error('引导包文件名必须符合 dsh-cc-bootstrap-<版本>.tgz')
    if(!Buffer.isBuffer(bytes)||bytes.length===0||bytes.length>MAX_BOOTSTRAP_BYTES)throw new Error('引导包大小无效（上限 64 MiB）')
    const manifest=readNpmManifest(bytes)
    if(manifest.name!=='dsh-cc-bootstrap'||manifest.version!==match[1]||!manifest.dsh?.bundle?.patch){
      throw new Error('引导包 package.json 身份、版本或 DSH Bundle 配置不匹配')
    }
    const target=join(this.root,'bootstrap',filename)
    const digest=sha256(bytes)
    if(existsSync(target)){
      if(sha256(readFileSync(target))!==digest){
        throw new Error('已登记的引导包版本不可覆盖，请递增版本号后重新打包上传')
      }
      return {name:filename,version:manifest.version,bytes:bytes.length,sha256:digest,alreadyExists:true}
    }
    writeReleaseFile(target,bytes)
    this._bootstrapCache.delete(filename)
    this.audit('upload-bootstrap','dsh-cc-bootstrap',manifest.version)
    return {name:filename,version:manifest.version,bytes:bytes.length,sha256:digest}
  }
  recordDownload(id,version){
    try{
      const now=new Date().toISOString()
      this.db.prepare(
        'INSERT INTO download_stats(id,version,count,last_at) VALUES(?,?,1,?) ON CONFLICT(id,version) DO UPDATE SET count=count+1, last_at=excluded.last_at',
      ).run(id,version,now)
      this._cache.downloadStatsBytes = null
      this._cache.downloadStatsEtag = null
    }catch{/* Best-effort metrics must never disrupt downloads. */}
  }
  downloadStats(){
    const rows=this.db.prepare('SELECT id,version,count,last_at FROM download_stats ORDER BY count DESC, id ASC, version DESC').all()
    let totalDownloads=0
    const byCapability={}
    for(const row of rows){
      totalDownloads+=row.count
      byCapability[row.id]=(byCapability[row.id]??0)+row.count
    }
    return {totalDownloads,byCapability,byVersion:rows}
  }
  publicDownloadStatsResponse(){
    if(!this._cache.downloadStatsBytes){
      const rows=this.db.prepare('SELECT id, SUM(count) AS total FROM download_stats GROUP BY id ORDER BY id ASC').all()
      const byCapability={}
      for(const row of rows){
        if(PLATFORM_DOWNLOAD_IDS.has(row.id))continue
        byCapability[row.id]=Number(row.total??0)
      }
      const bytes=Buffer.from(JSON.stringify({schemaVersion:1,byCapability}))
      this._cache.downloadStatsBytes=bytes
      this._cache.downloadStatsEtag='"'+sha256(bytes)+'"'
    }
    return {bytes:this._cache.downloadStatsBytes,etag:this._cache.downloadStatsEtag}
  }
  recordTelemetryReport(report, { now = Date.now() } = {}){
    if(typeof report!=='object'||report===null||Array.isArray(report))throw new Error('上报数据格式无效')
    if(report.schemaVersion!==1)throw new Error('不支持的上报协议版本')
    const terminalId=typeof report.terminalId==='string'?report.terminalId.trim().toLowerCase():''
    if(!UUID_V4.test(terminalId))throw new Error('无效的终端标识')
    const seq=Number.isSafeInteger(report.seq)&&report.seq>=0?report.seq:0
    const env=typeof report.env==='object'&&report.env!==null?report.env:{}
    const platform=boundedString(env.platform,32)
    const arch=boundedString(env.arch,32)
    const dsh=boundedString(env.dsh,64)
    const core=boundedString(env.core,64)
    const bootstrap=boundedString(env.bootstrap,64)
    const state=typeof report.state==='object'&&report.state!==null?report.state:{}
    const recoveryRequired=state.recoveryRequired===true?1:0
    const rawItems=Array.isArray(state.items)?state.items.slice(0,TELEMETRY_MAX_ITEMS):[]
    const rawUsage=Array.isArray(report.usage)?report.usage.slice(0,TELEMETRY_MAX_USAGE):[]
    const rawFailures=Array.isArray(report.failures)?report.failures.slice(0,TELEMETRY_MAX_FAILURES):[]
    const knownIds=new Set(this.db.prepare('SELECT DISTINCT id FROM versions').all().map(r=>r.id))
    const nowIso=new Date(now).toISOString()
    const minDate=dateDaysAgo(TELEMETRY_USAGE_RETENTION_DAYS,now)
    const maxDate=dateDaysAgo(-2,now)

    const result=this.transaction(()=>{
      this.db.prepare(
        `INSERT INTO terminals(id,first_seen,last_seen,platform,arch,dsh,core,bootstrap,recovery_required,last_seq)
         VALUES(?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           last_seen=excluded.last_seen,
           platform=excluded.platform,
           arch=excluded.arch,
           dsh=excluded.dsh,
           core=excluded.core,
           bootstrap=excluded.bootstrap,
           recovery_required=excluded.recovery_required,
           last_seq=MAX(terminals.last_seq,excluded.last_seq)`,
      ).run(terminalId,nowIso,nowIso,platform,arch,dsh,core,bootstrap,recoveryRequired,seq)

      this.db.prepare('DELETE FROM terminal_items WHERE terminal_id=?').run(terminalId)
      const insertItem=this.db.prepare(
        `INSERT INTO terminal_items(terminal_id,item_id,version,enabled,health,updated)
         VALUES(?,?,?,?,?,?)
         ON CONFLICT(terminal_id,item_id) DO UPDATE SET
           version=excluded.version,enabled=excluded.enabled,health=excluded.health,updated=excluded.updated`,
      )
      let acceptedItems=0
      for(const entry of rawItems){
        if(typeof entry!=='object'||entry===null)continue
        if(typeof entry.id!=='string'||!ID.test(entry.id)||!knownIds.has(entry.id))continue
        const version=boundedString(entry.version,64,'0.0.0')
        const enabled=entry.enabled===false?0:1
        const health=boundedString(entry.health,32,'unknown')
        insertItem.run(terminalId,entry.id,version,enabled,health,nowIso)
        acceptedItems+=1
      }

      const upsertUsage=this.db.prepare(
        `INSERT INTO usage_daily(terminal_id,date,item_id,version,calls,errors,sessions)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(terminal_id,date,item_id,version) DO UPDATE SET
           calls=excluded.calls,errors=excluded.errors,sessions=excluded.sessions`,
      )
      let acceptedUsage=0
      for(const row of rawUsage){
        if(typeof row!=='object'||row===null)continue
        if(typeof row.date!=='string'||!ISO_DATE.test(row.date)||row.date<minDate||row.date>maxDate)continue
        if(typeof row.id!=='string'||!ID.test(row.id)||!knownIds.has(row.id))continue
        const version=boundedString(row.version,64,'0.0.0')
        const calls=Number.isSafeInteger(row.calls)&&row.calls>=0?Math.min(row.calls,1_000_000):0
        const errors=Number.isSafeInteger(row.errors)&&row.errors>=0?Math.min(row.errors,calls):0
        const sessions=Number.isSafeInteger(row.sessions)&&row.sessions>=0?Math.min(row.sessions,Math.max(calls,1)):0
        if(calls===0&&errors===0&&sessions===0)continue
        upsertUsage.run(terminalId,row.date,row.id,version,calls,errors,sessions)
        acceptedUsage+=1
      }

      const insertFailure=this.db.prepare(
        `INSERT OR IGNORE INTO terminal_failures(terminal_id,at,item_id,version,action,code)
         VALUES(?,?,?,?,?,?)`,
      )
      let acceptedFailures=0
      for(const fail of rawFailures){
        if(typeof fail!=='object'||fail===null)continue
        if(typeof fail.id!=='string'||!ID.test(fail.id)||!knownIds.has(fail.id))continue
        const at=typeof fail.at==='string'&&!Number.isNaN(Date.parse(fail.at))?new Date(fail.at).toISOString():nowIso
        const version=boundedString(fail.version,64,'unknown')
        const action=boundedString(fail.action,32,'unknown')
        const code=boundedString(fail.code,64,'operation-failed')
        insertFailure.run(terminalId,at,fail.id,version,action,code)
        acceptedFailures+=1
      }

      return {ok:true,acceptedItems,acceptedUsage,acceptedFailures}
    })

    if(now-this._lastTelemetryPruneAt>=TELEMETRY_PRUNE_INTERVAL_MS){
      this._lastTelemetryPruneAt=now
      try{
        this.db.prepare('DELETE FROM usage_daily WHERE date<?').run(minDate)
        this.db.prepare('DELETE FROM terminal_failures WHERE at<?').run(isoDaysAgo(TELEMETRY_FAILURE_RETENTION_DAYS,now))
      }catch{/* Best-effort retention pruning. */}
    }
    return result
  }
  telemetryOverview({ now = Date.now() } = {}){
    const since24hIso=isoDaysAgo(1,now)
    const since7dIso=isoDaysAgo(7,now)
    const since30dIso=isoDaysAgo(30,now)
    const todayDate=dateDaysAgo(0,now)
    const since7dDate=dateDaysAgo(6,now)
    const prev7dStartDate=dateDaysAgo(13,now)
    const since30dDate=dateDaysAgo(29,now)

    const totalTerminals=Number(this.db.prepare('SELECT COUNT(*) AS c FROM terminals').get()?.c??0)
    const activeTerminals24h=Number(this.db.prepare('SELECT COUNT(*) AS c FROM terminals WHERE last_seen>=?').get(since24hIso)?.c??0)
    const activeTerminals7d=Number(this.db.prepare('SELECT COUNT(*) AS c FROM terminals WHERE last_seen>=?').get(since7dIso)?.c??0)
    const activeTerminals30d=Number(this.db.prepare('SELECT COUNT(*) AS c FROM terminals WHERE last_seen>=?').get(since30dIso)?.c??0)
    const newTerminals7d=Number(this.db.prepare('SELECT COUNT(*) AS c FROM terminals WHERE first_seen>=?').get(since7dIso)?.c??0)
    const recoveryRequiredCount=Number(this.db.prepare('SELECT COUNT(*) AS c FROM terminals WHERE recovery_required=1 AND last_seen>=?').get(since30dIso)?.c??0)

    const usageToday=this.db.prepare('SELECT COALESCE(SUM(calls),0) AS calls, COALESCE(SUM(errors),0) AS errors, COALESCE(SUM(sessions),0) AS sessions FROM usage_daily WHERE date=?').get(todayDate)
    const usage7d=this.db.prepare('SELECT COALESCE(SUM(calls),0) AS calls, COALESCE(SUM(errors),0) AS errors, COALESCE(SUM(sessions),0) AS sessions FROM usage_daily WHERE date>=?').get(since7dDate)
    const usagePrev7d=this.db.prepare('SELECT COALESCE(SUM(calls),0) AS calls, COALESCE(SUM(errors),0) AS errors, COALESCE(SUM(sessions),0) AS sessions FROM usage_daily WHERE date>=? AND date<?').get(prev7dStartDate,since7dDate)
    const usage30d=this.db.prepare('SELECT COALESCE(SUM(calls),0) AS calls, COALESCE(SUM(errors),0) AS errors, COALESCE(SUM(sessions),0) AS sessions FROM usage_daily WHERE date>=?').get(since30dDate)
    const totalFailures7d=Number(this.db.prepare('SELECT COUNT(*) AS c FROM terminal_failures WHERE at>=?').get(since7dIso)?.c??0)

    const platforms=this.db.prepare(
      "SELECT platform || '/' || arch AS key, COUNT(*) AS count FROM terminals WHERE last_seen>=? GROUP BY platform, arch ORDER BY count DESC, key ASC",
    ).all(since30dIso).map(r=>({key:r.key,count:Number(r.count)}))

    const dshVersions=this.db.prepare(
      'SELECT dsh AS version, COUNT(*) AS count FROM terminals WHERE last_seen>=? GROUP BY dsh ORDER BY count DESC, dsh DESC',
    ).all(since30dIso).map(r=>({version:r.version,count:Number(r.count)}))

    const coreVersions=this.db.prepare(
      'SELECT core AS version, COUNT(*) AS count FROM terminals WHERE last_seen>=? GROUP BY core ORDER BY count DESC, core DESC',
    ).all(since30dIso).map(r=>({version:r.version,count:Number(r.count)}))

    const bootstrapVersions=this.db.prepare(
      'SELECT bootstrap AS version, COUNT(*) AS count FROM terminals WHERE last_seen>=? GROUP BY bootstrap ORDER BY count DESC, bootstrap DESC',
    ).all(since30dIso).map(r=>({version:r.version,count:Number(r.count)}))

    const installAgg=this.db.prepare(
      `SELECT COUNT(*) AS totalInstalls,
              COALESCE(SUM(CASE WHEN ti.enabled=1 THEN 1 ELSE 0 END),0) AS enabledInstalls,
              COALESCE(SUM(CASE WHEN ti.enabled=1 AND ti.health='ready' THEN 1 ELSE 0 END),0) AS healthyInstalls,
              COALESCE(SUM(CASE WHEN ti.enabled=0 OR ti.health='disabled' THEN 1 ELSE 0 END),0) AS disabledInstalls,
              COALESCE(SUM(CASE WHEN ti.enabled=1 AND ti.health NOT IN ('ready','disabled') THEN 1 ELSE 0 END),0) AS unhealthyInstalls
       FROM terminal_items ti
       JOIN terminals t ON t.id = ti.terminal_id
       WHERE t.last_seen>=?`,
    ).get(since30dIso)
    const totalInstalls=Number(installAgg?.totalInstalls??0)
    const installationSummary={
      totalInstalls,
      enabledInstalls:Number(installAgg?.enabledInstalls??0),
      healthyInstalls:Number(installAgg?.healthyInstalls??0),
      disabledInstalls:Number(installAgg?.disabledInstalls??0),
      unhealthyInstalls:Number(installAgg?.unhealthyInstalls??0),
      avgInstallsPerTerminal:activeTerminals30d>0?Number((totalInstalls/activeTerminals30d).toFixed(1)):0,
    }

    const unhealthyByCapability=this.db.prepare(
      `SELECT ti.item_id AS itemId,
              COUNT(DISTINCT ti.terminal_id) AS terminals,
              COALESCE(SUM(CASE WHEN ti.health='restart-required' THEN 1 ELSE 0 END),0) AS restartRequired
       FROM terminal_items ti
       JOIN terminals t ON t.id = ti.terminal_id
       WHERE t.last_seen>=? AND ti.enabled=1 AND ti.health NOT IN ('ready','disabled')
       GROUP BY ti.item_id
       ORDER BY terminals DESC, ti.item_id ASC LIMIT 6`,
    ).all(since30dIso).map(r=>({
      itemId:r.itemId,
      terminals:Number(r.terminals??0),
      restartRequired:Number(r.restartRequired??0),
    }))

    const topFailures7d=this.db.prepare(
      `SELECT item_id AS itemId, action, code, COUNT(*) AS count, COUNT(DISTINCT terminal_id) AS terminals
       FROM terminal_failures WHERE at>=?
       GROUP BY item_id, action, code
       ORDER BY count DESC, item_id ASC LIMIT 8`,
    ).all(since7dIso).map(r=>({itemId:r.itemId,action:r.action,code:r.code,count:Number(r.count),terminals:Number(r.terminals)}))

    const dailyMap=new Map()
    for(const row of this.db.prepare(
      `SELECT date, SUM(calls) AS calls, SUM(errors) AS errors, SUM(sessions) AS sessions, COUNT(DISTINCT terminal_id) AS activeTerminals
       FROM usage_daily WHERE date>=? GROUP BY date ORDER BY date ASC`,
    ).all(since30dDate)){
      dailyMap.set(row.date,{
        date:row.date,
        calls:Number(row.calls??0),
        errors:Number(row.errors??0),
        sessions:Number(row.sessions??0),
        activeTerminals:Number(row.activeTerminals??0),
      })
    }
    const dailyCalls30d=[]
    for(let offset=29;offset>=0;offset-=1){
      const date=dateDaysAgo(offset,now)
      dailyCalls30d.push(dailyMap.get(date)??{date,calls:0,errors:0,sessions:0,activeTerminals:0})
    }
    const dailyCalls=dailyCalls30d.slice(-14)

    return {
      totalTerminals,
      activeTerminals24h,
      activeTerminals7d,
      activeTerminals30d,
      newTerminals7d,
      recoveryRequiredCount,
      callsToday:Number(usageToday?.calls??0),
      errorsToday:Number(usageToday?.errors??0),
      totalCalls7d:Number(usage7d?.calls??0),
      totalErrors7d:Number(usage7d?.errors??0),
      totalSessions7d:Number(usage7d?.sessions??0),
      totalCallsPrev7d:Number(usagePrev7d?.calls??0),
      totalCalls30d:Number(usage30d?.calls??0),
      totalErrors30d:Number(usage30d?.errors??0),
      totalSessions30d:Number(usage30d?.sessions??0),
      totalFailures7d,
      installationSummary,
      unhealthyByCapability,
      platforms,
      dshVersions,
      coreVersions,
      bootstrapVersions,
      topFailures7d,
      dailyCalls,
      dailyCalls30d,
      generatedAt:new Date(now).toISOString(),
    }
  }
  telemetryCapabilities({ now = Date.now() } = {}){
    const since7dDate=dateDaysAgo(6,now)
    const since30dDate=dateDaysAgo(29,now)
    const since30dIso=isoDaysAgo(30,now)
    const downloads=this.downloadStats().byCapability
    const byId={}
    const ensure=id=>{
      if(!byId[id]){
        byId[id]={
          id,
          downloads:downloads[id]??0,
          installedTerminals:0,
          enabledTerminals:0,
          activeTerminals7d:0,
          activeTerminals30d:0,
          calls7d:0,
          errors7d:0,
          calls30d:0,
          errors30d:0,
        }
      }
      return byId[id]
    }
    for(const row of this.db.prepare('SELECT DISTINCT id FROM versions').all()){
      if(!PLATFORM_DOWNLOAD_IDS.has(row.id))ensure(row.id)
    }
    for(const row of this.db.prepare(
      `SELECT ti.item_id AS id,
              COUNT(DISTINCT ti.terminal_id) AS installed,
              SUM(CASE WHEN ti.enabled=1 THEN 1 ELSE 0 END) AS enabled
       FROM terminal_items ti
       JOIN terminals t ON t.id = ti.terminal_id
       WHERE t.last_seen>=?
       GROUP BY ti.item_id`,
    ).all(since30dIso)){
      const entry=ensure(row.id)
      entry.installedTerminals=Number(row.installed??0)
      entry.enabledTerminals=Number(row.enabled??0)
    }
    for(const row of this.db.prepare(
      `SELECT item_id AS id,
              COUNT(DISTINCT terminal_id) AS active,
              SUM(calls) AS calls,
              SUM(errors) AS errors
       FROM usage_daily WHERE date>=? AND calls>0 GROUP BY item_id`,
    ).all(since7dDate)){
      const entry=ensure(row.id)
      entry.activeTerminals7d=Number(row.active??0)
      entry.calls7d=Number(row.calls??0)
      entry.errors7d=Number(row.errors??0)
    }
    for(const row of this.db.prepare(
      `SELECT item_id AS id,
              COUNT(DISTINCT terminal_id) AS active,
              SUM(calls) AS calls,
              SUM(errors) AS errors
       FROM usage_daily WHERE date>=? AND calls>0 GROUP BY item_id`,
    ).all(since30dDate)){
      const entry=ensure(row.id)
      entry.activeTerminals30d=Number(row.active??0)
      entry.calls30d=Number(row.calls??0)
      entry.errors30d=Number(row.errors??0)
    }
    return {byCapability:byId,generatedAt:new Date(now).toISOString()}
  }
  telemetryCapabilityDetail(id,{ now = Date.now() } = {}){
    if(typeof id!=='string'||!ID.test(id))throw new Error('无效的能力 ID')
    const since30dDate=dateDaysAgo(29,now)
    const since30dIso=isoDaysAgo(30,now)
    const summary=this.telemetryCapabilities({now}).byCapability[id]??{
      id,
      downloads:this.downloadStats().byCapability[id]??0,
      installedTerminals:0,
      enabledTerminals:0,
      activeTerminals7d:0,
      activeTerminals30d:0,
      calls7d:0,
      errors7d:0,
      calls30d:0,
      errors30d:0,
    }
    const usedInstalled30d=Number(this.db.prepare(
      `SELECT COUNT(DISTINCT ti.terminal_id) AS c
       FROM terminal_items ti
       JOIN terminals t ON t.id = ti.terminal_id
       WHERE ti.item_id=? AND t.last_seen>=?
         AND EXISTS (SELECT 1 FROM usage_daily u WHERE u.terminal_id=ti.terminal_id AND u.item_id=ti.item_id AND u.date>=? AND u.calls>0)`,
    ).get(id,since30dIso,since30dDate)?.c??0)
    const unusedInstalled30d=Math.max(0,summary.installedTerminals-usedInstalled30d)
    const versionDistribution=this.db.prepare(
      `SELECT ti.version,
              COUNT(*) AS installedTerminals,
              SUM(CASE WHEN ti.enabled=1 THEN 1 ELSE 0 END) AS enabledTerminals,
              SUM(CASE WHEN ti.health NOT IN ('ready','disabled') THEN 1 ELSE 0 END) AS unhealthyTerminals
       FROM terminal_items ti
       JOIN terminals t ON t.id = ti.terminal_id
       WHERE ti.item_id=? AND t.last_seen>=?
       GROUP BY ti.version
       ORDER BY installedTerminals DESC, ti.version DESC`,
    ).all(id,since30dIso).map(r=>({
      version:r.version,
      installedTerminals:Number(r.installedTerminals??0),
      enabledTerminals:Number(r.enabledTerminals??0),
      unhealthyTerminals:Number(r.unhealthyTerminals??0),
    }))
    const dailyMap=new Map()
    for(const row of this.db.prepare(
      `SELECT date, SUM(calls) AS calls, SUM(errors) AS errors, COUNT(DISTINCT terminal_id) AS activeTerminals
       FROM usage_daily WHERE item_id=? AND date>=? GROUP BY date ORDER BY date ASC`,
    ).all(id,since30dDate)){
      dailyMap.set(row.date,{date:row.date,calls:Number(row.calls??0),errors:Number(row.errors??0),activeTerminals:Number(row.activeTerminals??0)})
    }
    const dailyTrend=[]
    for(let offset=29;offset>=0;offset-=1){
      const date=dateDaysAgo(offset,now)
      dailyTrend.push(dailyMap.get(date)??{date,calls:0,errors:0,activeTerminals:0})
    }
    const topFailures30d=this.db.prepare(
      `SELECT version, action, code, COUNT(*) AS count, COUNT(DISTINCT terminal_id) AS terminals
       FROM terminal_failures WHERE item_id=? AND at>=?
       GROUP BY version, action, code
       ORDER BY count DESC, version DESC LIMIT 10`,
    ).all(id,since30dIso).map(r=>({
      version:r.version,
      action:r.action,
      code:r.code,
      count:Number(r.count),
      terminals:Number(r.terminals),
    }))
    return {
      ...summary,
      unusedInstalled30d,
      versionDistribution,
      dailyTrend,
      topFailures30d,
      generatedAt:new Date(now).toISOString(),
    }
  }
  createBackup(destinationRoot=join(this.root,'backups')){
    const stamp=new Date().toISOString().replaceAll(':','').replaceAll('-','').replace(/\..+$/u,'')
    const name=`backup-${stamp}-${randomUUID().slice(0,6)}`
    const targetDir=join(destinationRoot,name)
    mkdirSync(targetDir,{recursive:true})
    const dbTarget=join(targetDir,'catalog.sqlite')
    const escaped=dbTarget.replaceAll("'","''")
    this.db.exec(`VACUUM INTO '${escaped}'`)
    for(const folder of ['packages','uploads','bootstrap']){
      const src=join(this.root,folder)
      if(existsSync(src))cpSync(src,join(targetDir,folder),{recursive:true})
    }
    const dbSha256=sha256(readFileSync(dbTarget))
    const dirBytes=dir=>{
      let total=0
      try{
        for(const entry of readdirSync(dir,{withFileTypes:true})){
          const full=join(dir,entry.name)
          if(entry.isDirectory())total+=dirBytes(full)
          else if(entry.isFile())total+=statSync(full).size
        }
      }catch{/* Ignore */}
      return total
    }
    const bytes=dirBytes(targetDir)
    const revision=this.currentRevision()
    const createdAt=new Date().toISOString()
    const manifest={schemaVersion:1,name,revision,dbSha256,bytes,createdAt}
    writeFileSync(join(targetDir,'backup-manifest.json'),JSON.stringify(manifest,null,2)+'\n')
    this.audit('backup','system',`rev-${revision}`)
    return {...manifest,path:targetDir}
  }
  get catalogUrl(){
    const row=this.db.prepare("SELECT value FROM admin_settings WHERE key='catalogUrl'").get()
    if(row&&typeof row.value==='string'){
      try{
        const parsed=JSON.parse(row.value)
        if(typeof parsed==='string'&&parsed.trim()!=='')return parsed
      }catch{/* Ignore malformed setting */}
    }
    return this._envCatalogUrl
  }
  _readSetting(key,fallback){
    const row=this.db.prepare('SELECT value FROM admin_settings WHERE key=?').get(key)
    if(!row)return fallback
    try{return JSON.parse(row.value)}catch{return fallback}
  }
  getRawSettings(){
    const configuredCatalogUrl=this._readSetting('catalogUrl','')
    const rawPresets=this._readSetting('scenarioPresets',null)
    const scenarioPresets=Array.isArray(rawPresets)&&rawPresets.length>0?rawPresets:[...DEFAULT_SCENARIO_PRESETS]
    const rawLlm=this._readSetting('llm',null)
    const llm={
      enabled:rawLlm?.enabled===true,
      baseUrl:typeof rawLlm?.baseUrl==='string'?rawLlm.baseUrl:'',
      model:typeof rawLlm?.model==='string'?rawLlm.model:'',
      apiKey:typeof rawLlm?.apiKey==='string'?rawLlm.apiKey:'',
    }
    return {
      catalogUrl:typeof configuredCatalogUrl==='string'?configuredCatalogUrl:'',
      envCatalogUrl:this._envCatalogUrl??'',
      effectiveCatalogUrl:this.catalogUrl??'',
      scenarioPresets,
      llm,
    }
  }
  getScenarioUsageCounts(){
    const rows=this.db.prepare('SELECT id,version,item FROM versions').all()
    const latestById=new Map()
    for(const row of rows){
      const item=JSON.parse(row.item)
      if(item.type==='core')continue
      const prev=latestById.get(row.id)
      if(!prev||compareVersions(row.version,prev.version)>0)latestById.set(row.id,{version:row.version,item})
    }
    const overrides=this.getCapabilityOverrides()
    const counts={}
    for(const [id,{item}] of latestById){
      const effective=this._applyOverride(item,overrides.get(id))
      for(const tag of effective.scenarios??[]){
        counts[tag]=(counts[tag]??0)+1
      }
    }
    return counts
  }
  getPublicSettings(){
    const raw=this.getRawSettings()
    return {
      catalogUrl:raw.catalogUrl,
      envCatalogUrl:raw.envCatalogUrl,
      effectiveCatalogUrl:raw.effectiveCatalogUrl,
      scenarioPresets:raw.scenarioPresets,
      scenarioCounts:this.getScenarioUsageCounts(),
      llm:{
        enabled:raw.llm.enabled,
        baseUrl:raw.llm.baseUrl,
        model:raw.llm.model,
        hasApiKey:raw.llm.apiKey.length>0,
        apiKeyMasked:maskApiKey(raw.llm.apiKey),
      },
    }
  }
  _latestNonCoreCapabilities(){
    const rows=this.db.prepare('SELECT id,version,state,item FROM versions').all()
    const latestById=new Map()
    const publishedIds=new Set()
    for(const row of rows){
      const item=JSON.parse(row.item)
      if(item.type==='core')continue
      if(row.state==='published')publishedIds.add(row.id)
      const prev=latestById.get(row.id)
      if(!prev||compareVersions(row.version,prev.version)>0)latestById.set(row.id,{version:row.version,item})
    }
    return {latestById,publishedIds}
  }
  renameScenarioTag(oldTag,newTag){
    const from=String(oldTag??'').trim()
    const to=String(newTag??'').trim()
    if(!from||!to)throw new Error('原分类名称和新分类名称均不能为空')
    if(to.length>24)throw new Error('标准业务场景标签单个不能超过 24 个字符')
    if(from===to)throw new Error('新分类名称与原名称相同')
    return this.transaction(()=>{
      const current=this.getRawSettings()
      if(!current.scenarioPresets.includes(from))throw new Error('未找到要重命名的分类标签')
      const nextPresets=[]
      const seen=new Set()
      for(const tag of current.scenarioPresets){
        const mapped=tag===from?to:tag
        if(seen.has(mapped))continue
        seen.add(mapped)
        nextPresets.push(mapped)
      }
      const now=new Date().toISOString()
      this.db.prepare(
        'INSERT INTO admin_settings(key,value,updated) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated',
      ).run('scenarioPresets',JSON.stringify(nextPresets),now)

      const {latestById,publishedIds}=this._latestNonCoreCapabilities()
      const overrides=this.getCapabilityOverrides()
      const upsertOverride=this.db.prepare(
        `INSERT INTO capability_overrides(id,scenarios,trial_enabled,trial_prompt,updated)
         VALUES(?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           scenarios=excluded.scenarios,
           trial_enabled=excluded.trial_enabled,
           trial_prompt=excluded.trial_prompt,
           updated=excluded.updated`,
      )
      const affectedIds=[]
      let anyPublished=false
      for(const [id,{item}] of latestById){
        const existingOverride=overrides.get(id)
        const effective=this._applyOverride(item,existingOverride)
        if(!Array.isArray(effective.scenarios)||!effective.scenarios.includes(from))continue
        const nextScenarios=[...new Set(effective.scenarios.map(t=>t===from?to:t))]
        upsertOverride.run(
          id,
          JSON.stringify(nextScenarios),
          existingOverride?.trialEnabled===null||existingOverride?.trialEnabled===undefined?null:(existingOverride.trialEnabled?1:0),
          existingOverride?.trialPrompt??null,
          now,
        )
        affectedIds.push(id)
        if(publishedIds.has(id))anyPublished=true
      }
      if(anyPublished){
        const nextRevision=this.nextRevisionValue()
        this.db.prepare("UPDATE meta SET value=? WHERE key='revision'").run(nextRevision)
        this.invalidateCache()
        this.catalog()
      }
      this.audit('rename-scenario','system',`${from}->${to}`)
      if(anyPublished)this.invalidateCache()
      return {
        settings:this.getPublicSettings(),
        affectedIds,
        liveUpdated:anyPublished,
        revision:this.currentRevision(),
      }
    })
  }
  deleteScenarioTag(tag,{removeFromCapabilities=false}={}){
    const target=String(tag??'').trim()
    if(!target)throw new Error('请指定要删除的分类标签')
    return this.transaction(()=>{
      const current=this.getRawSettings()
      if(!current.scenarioPresets.includes(target))throw new Error('未找到要删除的分类标签')
      const nextPresets=current.scenarioPresets.filter(t=>t!==target)
      if(nextPresets.length===0)throw new Error('请至少保留 1 个标准业务场景标签')
      const now=new Date().toISOString()
      this.db.prepare(
        'INSERT INTO admin_settings(key,value,updated) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated',
      ).run('scenarioPresets',JSON.stringify(nextPresets),now)

      const affectedIds=[]
      let anyPublished=false
      if(removeFromCapabilities===true){
        const {latestById,publishedIds}=this._latestNonCoreCapabilities()
        const overrides=this.getCapabilityOverrides()
        const upsertOverride=this.db.prepare(
          `INSERT INTO capability_overrides(id,scenarios,trial_enabled,trial_prompt,updated)
           VALUES(?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET
             scenarios=excluded.scenarios,
             trial_enabled=excluded.trial_enabled,
             trial_prompt=excluded.trial_prompt,
             updated=excluded.updated`,
        )
        for(const [id,{item}] of latestById){
          const existingOverride=overrides.get(id)
          const effective=this._applyOverride(item,existingOverride)
          if(!Array.isArray(effective.scenarios)||!effective.scenarios.includes(target))continue
          const nextScenarios=effective.scenarios.filter(t=>t!==target)
          upsertOverride.run(
            id,
            JSON.stringify(nextScenarios),
            existingOverride?.trialEnabled===null||existingOverride?.trialEnabled===undefined?null:(existingOverride.trialEnabled?1:0),
            existingOverride?.trialPrompt??null,
            now,
          )
          affectedIds.push(id)
          if(publishedIds.has(id))anyPublished=true
        }
      }
      if(anyPublished){
        const nextRevision=this.nextRevisionValue()
        this.db.prepare("UPDATE meta SET value=? WHERE key='revision'").run(nextRevision)
        this.invalidateCache()
        this.catalog()
      }
      this.audit('delete-scenario','system',removeFromCapabilities?`${target}(级联移除)`:target)
      if(anyPublished)this.invalidateCache()
      return {
        settings:this.getPublicSettings(),
        affectedIds,
        liveUpdated:anyPublished,
        revision:this.currentRevision(),
      }
    })
  }
  updateSettings(input){
    if(typeof input!=='object'||input===null||Array.isArray(input))throw new Error('配置参数无效')
    const current=this.getRawSettings()
    const nextCatalogUrl=input.catalogUrl!==undefined
      ?(String(input.catalogUrl??'').trim()?normalizeServerUrl(String(input.catalogUrl).trim()):'')
      :current.catalogUrl
    const nextPresets=input.scenarioPresets!==undefined
      ?normalizeScenarioList(input.scenarioPresets,{max:30,label:'标准业务场景标签'})
      :current.scenarioPresets
    if(nextPresets.length===0)throw new Error('请至少保留 1 个标准业务场景标签')
    let nextLlm=current.llm
    if(input.llm!==undefined){
      if(typeof input.llm!=='object'||input.llm===null||Array.isArray(input.llm))throw new Error('大模型配置格式无效')
      const enabled=input.llm.enabled===true
      const baseUrl=input.llm.baseUrl!==undefined?normalizeLlmBaseUrl(input.llm.baseUrl):current.llm.baseUrl
      const model=input.llm.model!==undefined?String(input.llm.model??'').trim().slice(0,128):current.llm.model
      let apiKey=current.llm.apiKey
      if(input.llm.clearApiKey===true)apiKey=''
      else if(typeof input.llm.apiKey==='string'&&input.llm.apiKey.trim()!=='')apiKey=input.llm.apiKey.trim().slice(0,512)
      if(enabled&&(!baseUrl||!model))throw new Error('启用大模型自动打标签时，请填写完整的接口地址和模型名称')
      nextLlm={enabled,baseUrl,model,apiKey}
    }
    const now=new Date().toISOString()
    const upsert=this.db.prepare('INSERT INTO admin_settings(key,value,updated) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated')
    this.transaction(()=>{
      upsert.run('catalogUrl',JSON.stringify(nextCatalogUrl),now)
      upsert.run('scenarioPresets',JSON.stringify(nextPresets),now)
      upsert.run('llm',JSON.stringify(nextLlm),now)
      this.audit('update-settings','system','settings')
    })
    if(nextCatalogUrl!==current.catalogUrl)this._bootstrapCache.clear()
    return this.getPublicSettings()
  }
  getCapabilityOverrides(){
    const map=new Map()
    for(const row of this.db.prepare('SELECT id,scenarios,trial_enabled,trial_prompt,updated FROM capability_overrides').all()){
      let scenarios=null
      if(typeof row.scenarios==='string'){
        try{
          const parsed=JSON.parse(row.scenarios)
          if(Array.isArray(parsed))scenarios=parsed
        }catch{/* Ignore */}
      }
      map.set(row.id,{
        scenarios,
        trialEnabled:row.trial_enabled===null||row.trial_enabled===undefined?null:row.trial_enabled===1,
        trialPrompt:typeof row.trial_prompt==='string'?row.trial_prompt:null,
        updated:row.updated,
      })
    }
    return map
  }
  getCapabilityOverridesObject(){
    return Object.fromEntries(this.getCapabilityOverrides())
  }
  _applyOverride(item,override){
    if(!override)return item
    const next={...item}
    if(Array.isArray(override.scenarios)){
      if(override.scenarios.length>0)next.scenarios=[...override.scenarios]
      else delete next.scenarios
    }
    const baseTrial=item.trial?{...item.trial}:undefined
    const effectivePrompt=typeof override.trialPrompt==='string'&&override.trialPrompt.trim()!==''
      ?override.trialPrompt.trim()
      :baseTrial?.prompt
    const effectiveEnabled=typeof override.trialEnabled==='boolean'
      ?override.trialEnabled
      :baseTrial?.enabled
    if(effectivePrompt){
      const nextTrial={...(baseTrial??{}),prompt:effectivePrompt}
      if(effectiveEnabled===false)nextTrial.enabled=false
      else delete nextTrial.enabled
      next.trial=nextTrial
    }else if(effectiveEnabled===false){
      delete next.trial
    }
    return next
  }
  updateCapabilityMetadata(id,input){
    if(typeof id!=='string'||!ID.test(id))throw new Error('无效能力 ID')
    if(typeof input!=='object'||input===null||Array.isArray(input))throw new Error('能力配置参数无效')
    return this.transaction(()=>{
      const rows=this.db.prepare('SELECT version,item,state FROM versions WHERE id=?').all(id)
      if(!rows.length)throw new Error('未找到该能力记录')
      const parsedRows=rows.map(r=>({version:r.version,state:r.state,item:JSON.parse(r.item)}))
      if(parsedRows.some(r=>r.item.type==='core'))throw new Error('核心运行组件不支持运营元数据覆写')
      const hasPublished=parsedRows.some(r=>r.state==='published')
      const latestRow=[...parsedRows].sort((a,b)=>compareVersions(b.version,a.version))[0]

      let savedOverride=null
      if(input.reset===true){
        this.db.prepare('DELETE FROM capability_overrides WHERE id=?').run(id)
      }else{
        const scenarios=input.scenarios===null||input.scenarios===undefined
          ?null
          :normalizeScenarioList(input.scenarios,{max:12,label:'业务场景标签'})
        let trialEnabled=null
        if(input.trialEnabled!==null&&input.trialEnabled!==undefined){
          if(typeof input.trialEnabled!=='boolean')throw new Error('「去使用」开关必须是布尔值')
          trialEnabled=input.trialEnabled
        }
        let trialPrompt=null
        if(input.trialPrompt!==null&&input.trialPrompt!==undefined){
          if(typeof input.trialPrompt!=='string')throw new Error('试用提示词必须是文本')
          const trimmed=input.trialPrompt.trim()
          if(trimmed.length>4000)throw new Error('试用提示词不能超过 4000 个字符')
          trialPrompt=trimmed||null
        }
        const effectivePrompt=trialPrompt??latestRow?.item?.trial?.prompt??''
        if(trialEnabled===true&&!effectivePrompt){
          throw new Error('开启「去使用」前请填写试用提示词')
        }
        if(scenarios===null&&trialEnabled===null&&trialPrompt===null){
          this.db.prepare('DELETE FROM capability_overrides WHERE id=?').run(id)
        }else{
          const now=new Date().toISOString()
          this.db.prepare(
            `INSERT INTO capability_overrides(id,scenarios,trial_enabled,trial_prompt,updated)
             VALUES(?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET
               scenarios=excluded.scenarios,
               trial_enabled=excluded.trial_enabled,
               trial_prompt=excluded.trial_prompt,
               updated=excluded.updated`,
          ).run(
            id,
            scenarios===null?null:JSON.stringify(scenarios),
            trialEnabled===null?null:(trialEnabled?1:0),
            trialPrompt,
            now,
          )
          savedOverride={scenarios,trialEnabled,trialPrompt,updated:now}
        }
      }
      if(hasPublished){
        const nextRevision=this.nextRevisionValue()
        this.db.prepare("UPDATE meta SET value=? WHERE key='revision'").run(nextRevision)
        this.invalidateCache()
        this.catalog()
      }
      this.audit('update-metadata',id,hasPublished?'live':'staged')
      if(hasPublished)this.invalidateCache()
      return {
        id,
        override:savedOverride,
        revision:this.currentRevision(),
        liveUpdated:hasPublished,
      }
    })
  }
  list(){return this.db.prepare('SELECT versions.*,upload_receipts.sha256 AS upload_sha256,upload_receipts.bytes AS upload_bytes FROM versions LEFT JOIN upload_receipts USING(id,version) ORDER BY created DESC').all().map(row=>({...row,item:JSON.parse(row.item)}))}
  auditList(){return this.db.prepare('SELECT * FROM audit ORDER BY seq DESC LIMIT 200').all()}
  _buildCatalog(){
    const rows=this.db.prepare("SELECT * FROM versions WHERE state='published'").all()
    const overrides=this.getCapabilityOverrides()
    const all=rows
      .map(row=>({...JSON.parse(row.item),firstPublishedAt:row.first_published,publishedAt:row.published}))
      .filter(item=>item.type!=='core')
      .map(item=>this._applyOverride(item,overrides.get(item.id)))
    const latest=new Map()
    for(const item of all)if(!latest.has(item.id)||compareVersions(item.version,latest.get(item.id).version)>0)latest.set(item.id,item)
    const items=[...latest.values()].sort((a,b)=>a.id.localeCompare(b.id))
    validateGraph(validateCatalog({schemaVersion:2,items,versions:all},'https://catalog.invalid/'))
    return signedCatalog({schemaVersion:2,name:'内网能力目录',generatedFor:'dsh-v0.2.1-rc.2',revision:this.currentRevision(),items,versions:all.sort((a,b)=>a.id.localeCompare(b.id)||compareVersions(b.version,a.version)),revocations:this.db.prepare("SELECT id,version FROM versions WHERE state='revoked' ORDER BY id,version").all()},this.privateKey)
  }
  catalogResponse(){
    const rev = this.currentRevision()
    if (this._cache.revision !== rev) this.invalidateCache()
    if (!this._cache.catalogBytes) {
      const data = this._buildCatalog()
      const bytes = Buffer.from(JSON.stringify(data))
      this._cache.revision = rev
      this._cache.catalog = data
      this._cache.catalogBytes = bytes
      this._cache.catalogEtag = '"' + sha256(bytes) + '"'
    }
    return { data: this._cache.catalog, bytes: this._cache.catalogBytes, etag: this._cache.catalogEtag }
  }
  catalog(){
    return structuredClone(this.catalogResponse().data)
  }
  _buildCoreIndex(){
    const rows=this.db.prepare("SELECT item FROM versions WHERE state='published'").all()
    const releases=rows
      .map(row=>JSON.parse(row.item))
      .filter(item=>item.type==='core')
      .map(item=>({version:item.version,archive:'core/dsh-cc-core-'+item.version+'.zip',sha256:item.artifact.sha256,bytes:item.artifact.bytes,compatibility:item.compatibility}))
      .sort((a,b)=>compareVersions(b.version,a.version))
    return signedCatalog({schemaVersion:1,protocolVersion:1,releases},this.privateKey)
  }
  coreIndexResponse(){
    const rev = this.currentRevision()
    if (this._cache.revision !== rev) this.invalidateCache()
    if (!this._cache.coreIndexBytes) {
      const data = this._buildCoreIndex()
      const bytes = Buffer.from(JSON.stringify(data))
      this._cache.revision = rev
      this._cache.coreIndex = data
      this._cache.coreIndexBytes = bytes
      this._cache.coreIndexEtag = '"' + sha256(bytes) + '"'
    }
    return { data: this._cache.coreIndex, bytes: this._cache.coreIndexBytes, etag: this._cache.coreIndexEtag }
  }
  coreIndex(){
    return structuredClone(this.coreIndexResponse().data)
  }
  coreArtifactMeta(path){
    const release=this.coreIndexResponse().data.releases.find(v=>'/'+v.archive===path)
    if (!release) return undefined
    const row = this.db.prepare('SELECT item FROM versions WHERE id=? AND version=?').get('dsh-cc-core', release.version)
    if (!row) return undefined
    const ref = JSON.parse(row.item).artifact
    return { filePath: join(this.root, ref.path), sha256: ref.sha256, bytes: ref.bytes }
  }
  coreArtifact(path){
    const meta = this.coreArtifactMeta(path)
    return meta ? this.readArtifact(meta) : undefined
  }
  artifactMeta(path){
    const match = releaseArtifactPath.exec(path)
    if (!match || !VERSION.test(match[2])) return undefined
    const row = this.db.prepare(
      "SELECT item FROM versions WHERE id=? AND version=? AND published IS NOT NULL AND state != 'revoked'",
    ).get(match[1], match[2])
    if (!row) return undefined
    const ref = artifactRefs(JSON.parse(row.item)).find(ref => ref.path === path)
    return ref ? { filePath: join(this.root, ref.path), sha256: ref.sha256, bytes: ref.bytes } : undefined
  }
  artifact(path){
    const meta = this.artifactMeta(path)
    return meta ? this.readArtifact(meta) : undefined
  }
  readArtifact(ref){
    const bytes=readFileSync(ref.filePath ?? join(this.root,ref.path))
    if(sha256(bytes)!==ref.sha256)throw new Error('制品摘要错误')
    return bytes
  }
  platformPackageMeta(name){
    if(!PLATFORM_PACKAGE.test(name))return undefined
    const filePath=join(this.root,'bootstrap',name)
    let stats
    try{
      stats=statSync(filePath)
      if(!stats.isFile())return undefined
    }catch{return undefined}
    if(!this.catalogUrl){
      return { filePath, bytes: stats.size, mtimeMs: stats.mtimeMs }
    }
    const cached=this._bootstrapCache.get(name)
    if(cached&&cached.mtimeMs===stats.mtimeMs&&cached.sourceSize===stats.size&&cached.catalogUrl===this.catalogUrl){
      return { filePath, body: cached.body, bytes: cached.bytes, sha256: cached.sha256, mtimeMs: stats.mtimeMs }
    }
    const raw=readFileSync(filePath)
    const configBytes=Buffer.from(`${JSON.stringify({ catalogUrl: this.catalogUrl })}\n`,'utf8')
    const body=patchTarGzFiles(raw,new Map([['package/catalog-config.json',configBytes]]))
    const digest=sha256(body)
    if(this._bootstrapCache.size>=16)this._bootstrapCache.clear()
    this._bootstrapCache.set(name,{
      mtimeMs: stats.mtimeMs,
      sourceSize: stats.size,
      catalogUrl: this.catalogUrl,
      body,
      bytes: body.byteLength,
      sha256: digest,
    })
    return { filePath, body, bytes: body.byteLength, sha256: digest, mtimeMs: stats.mtimeMs }
  }
  verifyIntegrity(){
    const rows = this.db.prepare('SELECT id, version, state, item FROM versions').all()
    let checkedFiles = 0
    const missingFiles = []
    const corruptedFiles = []
    for (const row of rows) {
      const item = JSON.parse(row.item)
      for (const ref of artifactRefs(item)) {
        const filePath = join(this.root, ref.path)
        if (!existsSync(filePath)) {
          missingFiles.push({ id: row.id, version: row.version, state: row.state, path: ref.path })
          continue
        }
        const bytes = readFileSync(filePath)
        checkedFiles += 1
        if (bytes.length !== ref.bytes || sha256(bytes) !== ref.sha256) {
          corruptedFiles.push({ id: row.id, version: row.version, state: row.state, path: ref.path })
        }
      }
    }
    const dirBytes = dir => {
      let total = 0
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) total += dirBytes(full)
          else if (entry.isFile()) total += statSync(full).size
        }
      } catch { /* Directory may not exist yet. */ }
      return total
    }
    const fileSize = filePath => { try { return statSync(filePath).size } catch { return 0 } }
    return {
      ok: missingFiles.length === 0 && corruptedFiles.length === 0,
      revision: this.currentRevision(),
      checkedFiles,
      missingFiles,
      corruptedFiles,
      storage: {
        packagesBytes: dirBytes(join(this.root, 'packages')),
        uploadsBytes: dirBytes(join(this.root, 'uploads')),
        dbBytes: fileSize(join(this.root, 'catalog.sqlite')),
        walBytes: fileSize(join(this.root, 'catalog.sqlite-wal')),
      },
      checkedAt: new Date().toISOString(),
    }
  }
  // 平台包不进入能力目录：终端首次安装引导插件时按版本直接下载。
  platformPackages(){
    let names=[]
    try{names=readdirSync(join(this.root,'bootstrap'))}catch{return []}
    return names
      .map(name=>{
        const match=PLATFORM_PACKAGE.exec(name)
        if(!match)return null
        const meta=this.platformPackageMeta(name)
        if(!meta)return null
        return {name,version:match[1],bytes:meta.bytes,modified:new Date(meta.mtimeMs).toISOString()}
      })
      .filter(Boolean)
      .sort((a,b)=>compareVersions(b.version,a.version))
  }
  platformPackage(name){
    const meta=this.platformPackageMeta(name)
    if(!meta)return undefined
    return meta.body??readFileSync(meta.filePath)
  }
}
