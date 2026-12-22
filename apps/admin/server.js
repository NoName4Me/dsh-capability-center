import { createServer } from 'node:http'
import { timingSafeEqual, createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { gzipSync } from 'node:zlib'
import { MAX_UPLOAD_BYTES } from '../../packages/publisher/index.js'
import { sha256 } from '../../packages/protocol/index.js'
import { normalizeServerUrl } from '../../packages/protocol/manifest.js'
import { Store } from './store.js'

const hash=x=>createHash('sha256').update(x).digest()
const assetCache=new Map()
const AUTH_WINDOW_MS=60_000
const AUTH_MAX_FAILURES=20
const MAX_BOOTSTRAP_UPLOAD_BYTES=64*1024*1024
const UPLOAD_WORKER_URL=new URL('./upload-worker.js',import.meta.url)

function validateUploadInWorker(buffer,{timeoutMs=60_000}={}){
  return new Promise((resolvePromise,rejectPromise)=>{
    const worker=new Worker(UPLOAD_WORKER_URL,{workerData:buffer})
    let settled=false
    const timer=setTimeout(()=>{
      if(settled)return
      settled=true
      worker.terminate().catch(()=>{})
      rejectPromise(new Error('能力包校验超时'))
    },timeoutMs)
    timer.unref?.()
    const done=(err,value)=>{
      if(settled)return
      settled=true
      clearTimeout(timer)
      if(err)rejectPromise(err)
      else resolvePromise(value)
    }
    worker.once('message',msg=>{
      if(!msg?.ok){done(new Error(msg?.error??'能力包校验失败'));return}
      const p=msg.parsed
      done(null,{
        item:p.item,
        body:p.body?Buffer.from(p.body):undefined,
        blobs:(p.blobs??[]).map(b=>({path:b.path,body:Buffer.from(b.body)})),
        upload:p.upload?Buffer.from(p.upload):undefined,
      })
    })
    worker.once('error',err=>done(err))
    worker.once('exit',code=>{if(code!==0)done(new Error(`能力包校验进程异常退出（${code}）`))})
  })
}

// 管理台静态资源查找顺序：显式环境变量 → 部署包内的 apps/admin/assets → 仓库开发构建产物。
function adminAssetPath(name){
  const candidates=[
    process.env.CAPABILITY_CENTER_ADMIN_ASSETS?new URL('file://'+process.env.CAPABILITY_CENTER_ADMIN_ASSETS.replace(/\\/gu,'/').replace(/\/?$/u,'/')+name):null,
    new URL('./assets/'+name,import.meta.url),
    new URL('../../.cache/vite/admin/'+name,import.meta.url),
  ].filter(Boolean)
  for(const candidate of candidates)if(existsSync(candidate))return fileURLToPath(candidate)
  return undefined
}
function cachedAsset(filePath){
  const stats=statSync(filePath)
  const hit=assetCache.get(filePath)
  if(hit&&hit.mtimeMs===stats.mtimeMs)return hit
  const raw=readFileSync(filePath)
  const entry={mtimeMs:stats.mtimeMs,raw,gzip:gzipSync(raw),etag:'"'+sha256(raw)+'"'}
  if(assetCache.size>=32)assetCache.clear()
  assetCache.set(filePath,entry)
  return entry
}
function acceptsGzip(req){
  return /\bgzip\b/iu.test(String(req.headers['accept-encoding']??''))
}
function sendEncoded(req,res,status,raw,etag,headers={}){
  if(req.headers['if-none-match']===etag){
    res.writeHead(304,{etag,'cache-control':headers['cache-control']??'no-cache'})
    res.end();return
  }
  const useGzip=raw.length>=1024&&acceptsGzip(req)
  const payload=useGzip?gzipSync(raw):raw
  const baseHeaders={
    etag,
    'cache-control':'no-cache',
    'x-content-type-options':'nosniff',
    'vary':'accept-encoding',
    ...(useGzip?{'content-encoding':'gzip'}:{}),
    'content-length':payload.length,
    ...headers,
  }
  res.writeHead(status,baseHeaders)
  res.end(req.method==='HEAD'?undefined:payload)
}
function sendCachedStatic(req,res,filePath,contentType,extraHeaders={}){
  const asset=cachedAsset(filePath)
  if(req.headers['if-none-match']===asset.etag){
    res.writeHead(304,{etag:asset.etag,'cache-control':extraHeaders['cache-control']??'no-cache'})
    res.end();return
  }
  const useGzip=asset.raw.length>=1024&&acceptsGzip(req)
  const payload=useGzip?asset.gzip:asset.raw
  res.writeHead(200,{
    'content-type':contentType,
    etag:asset.etag,
    'cache-control':'no-cache',
    'x-content-type-options':'nosniff',
    'vary':'accept-encoding',
    ...(useGzip?{'content-encoding':'gzip'}:{}),
    'content-length':payload.length,
    ...extraHeaders,
  })
  res.end(req.method==='HEAD'?undefined:payload)
}
async function streamFile(req,res,{filePath,body,contentType,etag,bytes,extraHeaders={}}){
  let total=bytes
  if(!Number.isFinite(total)){
    if(body){
      total=body.byteLength
    }else{
      const stats=await stat(filePath)
      total=stats.size
    }
  }
  if(etag&&req.headers['if-none-match']===etag){
    res.writeHead(304,{etag,'cache-control':'no-cache','x-content-type-options':'nosniff',...extraHeaders})
    res.end();return
  }
  const commonHeaders={
    'content-type':contentType,
    'accept-ranges':'bytes',
    'cache-control':'no-cache',
    'x-content-type-options':'nosniff',
    ...(etag?{etag}:{}),
    ...extraHeaders,
  }
  const rangeHeader=req.headers.range
  let start=0,end=total-1,status=200
  if(typeof rangeHeader==='string'&&rangeHeader.trim()!==''&&total>0){
    const match=/^bytes=(\d*)-(\d*)$/u.exec(rangeHeader.trim())
    if(!match||(match[1]===''&&match[2]==='')){
      res.writeHead(416,{'content-range':`bytes */${total}`,'x-content-type-options':'nosniff'})
      res.end();return
    }
    if(match[1]===''){
      const suffix=Number(match[2])
      if(!Number.isSafeInteger(suffix)||suffix<=0){
        res.writeHead(416,{'content-range':`bytes */${total}`,'x-content-type-options':'nosniff'})
        res.end();return
      }
      start=Math.max(0,total-suffix);end=total-1
    }else{
      start=Number(match[1])
      end=match[2]===''?total-1:Math.min(total-1,Number(match[2]))
    }
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=total){
      res.writeHead(416,{'content-range':`bytes */${total}`,'x-content-type-options':'nosniff'})
      res.end();return
    }
    status=206
    commonHeaders['content-range']=`bytes ${start}-${end}/${total}`
  }
  const length=total===0?0:end-start+1
  res.writeHead(status,{...commonHeaders,'content-length':length})
  if(req.method==='HEAD'||total===0){res.end();return}
  if(body){res.end(body.subarray(start,end+1));return}
  const stream=createReadStream(filePath,{start,end})
  const cleanup=()=>stream.destroy()
  res.once('close',cleanup)
  stream.on('error',()=>{res.off('close',cleanup);if(!res.headersSent)res.writeHead(500);res.destroy()})
  stream.on('end',()=>res.off('close',cleanup))
  stream.pipe(res)
}
function json(res,status,data,headers={}){
  const bytes=Buffer.from(JSON.stringify(data))
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','content-length':bytes.length,'x-content-type-options':'nosniff',...headers});res.end(bytes)
}
async function readJson(req){
  const mediaType=String(req.headers['content-type']??'').split(';',1)[0].trim().toLowerCase()
  if(mediaType!=='application/json')throw new Error('需要 JSON 请求')
  let size=0;const chunks=[]
  for await(const chunk of req){size+=chunk.length;if(size>64*1024)throw new Error('请求过大');chunks.push(chunk)}
  return JSON.parse(Buffer.concat(chunks).toString())
}
export function createAdmin({store,token,telemetryRateLimitMs=60_000}){
  if(typeof token!=='string'||token.length<24)throw new Error('CAPABILITY_CENTER_ADMIN_TOKEN 至少 24 字符')
  const tokenDigest=hash('Bearer '+token)
  const authorized=req=>timingSafeEqual(hash(String(req.headers.authorization??'')),tokenDigest)
  const authFailures=new Map()
  const telemetryLastSeen=new Map()
  let uploadInProgress=false
  const clientIp=req=>String(req.socket?.remoteAddress??'unknown')
  function checkTelemetryRateLimit(terminalId){
    if(telemetryRateLimitMs<=0)return 0
    const now=Date.now(),last=telemetryLastSeen.get(terminalId)
    if(last!==undefined&&now-last<telemetryRateLimitMs){
      return Math.max(1,Math.ceil((last+telemetryRateLimitMs-now)/1000))
    }
    if(telemetryLastSeen.size>=5000){
      for(const [key,ts] of telemetryLastSeen){
        if(now-ts>=telemetryRateLimitMs)telemetryLastSeen.delete(key)
      }
      if(telemetryLastSeen.size>=5000)telemetryLastSeen.delete(telemetryLastSeen.keys().next().value)
    }
    telemetryLastSeen.set(terminalId,now)
    return 0
  }
  function checkRateLimit(ip){
    const now=Date.now(),record=authFailures.get(ip)
    if(!record)return 0
    if(now-record.windowStart>AUTH_WINDOW_MS){authFailures.delete(ip);return 0}
    if(record.count>=AUTH_MAX_FAILURES){
      return Math.max(1,Math.ceil((record.windowStart+AUTH_WINDOW_MS-now)/1000))
    }
    return 0
  }
  function recordAuthFailure(ip){
    const now=Date.now(),record=authFailures.get(ip)
    if(!record||now-record.windowStart>AUTH_WINDOW_MS){
      if(authFailures.size>=1000)authFailures.delete(authFailures.keys().next().value)
      authFailures.set(ip,{count:1,windowStart:now})
    }else{
      record.count+=1
    }
  }
  return createServer(async(req,res)=>{
    const path=new URL(req.url,'http://local.invalid').pathname
    const isRead=req.method==='GET'||req.method==='HEAD'
    try{
      if(isRead&&path==='/healthz'){
        json(res,200,{ok:true,revision:store.currentRevision(),uptimeSeconds:Math.floor(process.uptime())});return
      }
      if(isRead&&path==='/'){
        sendCachedStatic(req,res,fileURLToPath(new URL('./index.html',import.meta.url)),'text/html; charset=utf-8',{
          'content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          'cache-control':'no-store',
        });return
      }
      if(isRead&&['/app.js','/style.css'].includes(path)){
        const assetPath=adminAssetPath(path.slice(1))
        if(!assetPath){json(res,503,{error:'管理网页脚本尚未构建，请运行 pnpm build:admin'});return}
        sendCachedStatic(req,res,assetPath,path.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8');return
      }
      if(isRead&&path==='/catalog.json'){
        const {bytes,etag}=store.catalogResponse()
        sendEncoded(req,res,200,bytes,etag,{'content-type':'application/json; charset=utf-8'});return
      }
      if(isRead&&path==='/core-release-index.json'){
        const {bytes,etag}=store.coreIndexResponse()
        sendEncoded(req,res,200,bytes,etag,{'content-type':'application/json; charset=utf-8'});return
      }
      if(isRead&&path==='/download-stats.json'){
        const {bytes,etag}=store.publicDownloadStatsResponse()
        sendEncoded(req,res,200,bytes,etag,{'content-type':'application/json; charset=utf-8'});return
      }
      if(req.method==='POST'&&path==='/api/telemetry/report'){
        const body=await readJson(req)
        const tid=typeof body?.terminalId==='string'?body.terminalId.trim().toLowerCase():''
        if(tid){
          const retryAfter=checkTelemetryRateLimit(tid)
          if(retryAfter>0){json(res,429,{error:'上报过于频繁，请稍后重试'},{'retry-after':String(retryAfter)});return}
        }
        json(res,200,store.recordTelemetryReport(body));return
      }
      // 平台包通道：引导插件不进能力目录，支持固定无版本号 URL（始终返回最新版）与按版本号下载（找不到时回退最新版）。
      if(isRead&&path==='/bootstrap-index.json'){
        json(res,200,{
          schemaVersion:1,
          packages:store.platformPackages(),
          ...(store.catalogUrl?{catalogUrl:store.catalogUrl}:{}),
        },{'cache-control':'no-cache'});return
      }
      if(isRead&&/^\/bootstrap\/dsh-cc-bootstrap(?:-[0-9A-Za-z.-]+)?\.tgz$/u.test(path)){
        const requested=path.slice('/bootstrap/'.length)
        if(requested.includes('..')){json(res,404,{error:'引导包不存在'});return}
        const isLatestAlias=requested==='dsh-cc-bootstrap.tgz'
        let servedName=requested
        let meta=isLatestAlias?undefined:store.platformPackageMeta(requested)
        let fallback=false
        if(!meta){
          const [latest]=store.platformPackages()
          if(!latest){json(res,404,{error:'引导包不存在'});return}
          meta=store.platformPackageMeta(latest.name)
          if(!meta){json(res,404,{error:'引导包不存在'});return}
          servedName=latest.name
          fallback=!isLatestAlias
        }
        const versionMatch=/^dsh-cc-bootstrap-(.+)\.tgz$/u.exec(servedName)
        const servedVersion=versionMatch?.[1]??''
        if(req.method==='GET'&&servedVersion)store.recordDownload('dsh-cc-bootstrap',servedVersion)
        const extraHeaders={
          'content-disposition':`attachment; filename="${servedName}"`,
          ...(servedVersion?{'x-dsh-cc-bootstrap-version':servedVersion}:{}),
          ...(fallback?{'x-dsh-cc-bootstrap-fallback':'latest'}:{}),
        }
        const etag=meta.sha256
          ?`"${servedVersion}-${meta.sha256}"`
          :`"${servedVersion}-${meta.bytes}-${Math.floor(meta.mtimeMs)}"`
        await streamFile(req,res,{
          filePath:meta.filePath,
          body:meta.body,
          contentType:'application/octet-stream',
          bytes:meta.bytes,
          etag,
          extraHeaders,
        });return
      }
      if(isRead&&/^\/core\/dsh-cc-core-[0-9A-Za-z.-]+\.zip$/.test(path)){
        const meta=store.coreArtifactMeta(path)
        if(!meta){json(res,404,{error:'核心制品不存在'});return}
        const versionMatch=/^\/core\/dsh-cc-core-(.+)\.zip$/u.exec(path)
        if(req.method==='GET'&&versionMatch)store.recordDownload('dsh-cc-core',versionMatch[1])
        await streamFile(req,res,{filePath:meta.filePath,contentType:'application/zip',bytes:meta.bytes,etag:`"${meta.sha256}"`});return
      }
      if(isRead&&path.startsWith('/packages/')){
        const rel=path.slice(1)
        const meta=store.artifactMeta(rel);if(!meta){json(res,404,{error:'制品不存在'});return}
        const parts=rel.split('/')
        const isPrimary=parts.length===4&&parts[3]!=='assets'
        const rangeHeader=typeof req.headers.range==='string'?req.headers.range.trim():''
        const isInitialFetch=!rangeHeader||/^bytes=0-/u.test(rangeHeader)
        if(req.method==='GET'&&isPrimary&&isInitialFetch)store.recordDownload(parts[1],parts[2])
        await streamFile(req,res,{filePath:meta.filePath,contentType:'application/octet-stream',bytes:meta.bytes,etag:`"${meta.sha256}"`});return
      }
      if(!path.startsWith('/api/admin/')){json(res,404,{error:'不存在'});return}
      const ip=clientIp(req),retryAfter=checkRateLimit(ip)
      if(retryAfter>0){json(res,429,{error:'认证失败次数过多，请稍后重试'},{'retry-after':String(retryAfter)});return}
      if(!authorized(req)){recordAuthFailure(ip);json(res,401,{error:'需要管理员凭据'});return}
      authFailures.delete(ip)
      if(req.method==='GET'&&path==='/api/admin/versions'){json(res,200,{versions:store.list(),audit:store.auditList(),stats:store.downloadStats()});return}
      if(req.method==='GET'&&path==='/api/admin/stats'){json(res,200,store.downloadStats());return}
      if(req.method==='GET'&&path==='/api/admin/telemetry/overview'){json(res,200,store.telemetryOverview());return}
      if(req.method==='GET'&&path==='/api/admin/telemetry/capabilities'){json(res,200,store.telemetryCapabilities());return}
      if(req.method==='GET'&&path.startsWith('/api/admin/telemetry/capabilities/')){
        const capId=decodeURIComponent(path.slice('/api/admin/telemetry/capabilities/'.length))
        json(res,200,store.telemetryCapabilityDetail(capId));return
      }
      if(req.method==='GET'&&path==='/api/admin/health'){
        json(res,200,{...store.verifyIntegrity(),uptimeSeconds:Math.floor(process.uptime()),memoryRssBytes:process.memoryUsage().rss});return
      }
      if(req.method==='POST'&&path==='/api/admin/upload'){
        const mediaType=String(req.headers['content-type']??'').split(';',1)[0].trim().toLowerCase()
        if(!['application/zip','application/octet-stream'].includes(mediaType))throw new Error('请上传 ZIP 文件')
        const declared=Number(req.headers['content-length'])
        if(Number.isFinite(declared)&&declared>MAX_UPLOAD_BYTES){json(res,413,{error:'ZIP 超过 128 MiB'});return}
        if(uploadInProgress){json(res,429,{error:'另一个能力包正在上传'});return}
        uploadInProgress=true
        try{
        let size=0;const chunks=[]
        for await(const chunk of req){size+=chunk.length;if(size>MAX_UPLOAD_BYTES)throw Error('ZIP 超过 128 MiB');chunks.push(chunk)}
        const parsed=await validateUploadInWorker(Buffer.concat(chunks,size))
        json(res,201,store.stage(parsed));return
        }finally{uploadInProgress=false}
      }
      if(req.method==='POST'&&path==='/api/admin/bootstrap'){
        const parsedUrl=new URL(req.url,'http://local.invalid')
        const filename=String(req.headers['x-filename']??parsedUrl.searchParams.get('filename')??'').trim()
        const declared=Number(req.headers['content-length'])
        if(Number.isFinite(declared)&&declared>MAX_BOOTSTRAP_UPLOAD_BYTES){json(res,413,{error:'引导包超过 64 MiB'});return}
        let size=0;const chunks=[]
        for await(const chunk of req){size+=chunk.length;if(size>MAX_BOOTSTRAP_UPLOAD_BYTES)throw Error('引导包超过 64 MiB');chunks.push(chunk)}
        json(res,201,store.savePlatformPackage(filename,Buffer.concat(chunks,size)));return
      }
      if(req.method==='POST'&&path==='/api/admin/delete-draft'){
        const body=await readJson(req);json(res,200,store.deleteDraft(body.id,body.version));return
      }
      if(req.method==='POST'&&path==='/api/admin/backup'){
        json(res,201,store.createBackup());return
      }
      if(req.method==='POST'&&path==='/api/admin/bump-revision'){
        const hasBody=Number(req.headers['content-length']??0)>0||String(req.headers['content-type']??'').toLowerCase().includes('application/json')
        const body=hasBody?await readJson(req):{}
        json(res,200,store.bumpRevision(body?.minRevision));return
      }
      if(req.method==='POST'&&path==='/api/admin/change'){
        const body=await readJson(req);json(res,200,store.change(body.id,body.version,body.action));return
      }
      if(req.method==='POST'&&path==='/api/admin/delist-capability'){
        const body=await readJson(req);json(res,200,store.delistCapability(body?.id));return
      }
      json(res,405,{error:'不支持的操作'})
    }catch(error){if(!res.headersSent)json(res,400,{error:String(error?.message??'操作失败').slice(0,500)});else res.destroy()}
  })
}

function lanIpv4(){
  for(const [name,list] of Object.entries(networkInterfaces())){
    for(const item of list??[]){
      if(item.internal||(item.family!=='IPv4'&&item.family!==4)||item.address.startsWith('169.254.'))continue
      if(/^(en0|eth0|wlan0|wi-fi)/iu.test(name))return item.address
    }
  }
  for(const list of Object.values(networkInterfaces())){
    for(const item of list??[]){
      if(!item.internal&&(item.family==='IPv4'||item.family===4)&&!item.address.startsWith('169.254.'))return item.address
    }
  }
  return null
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const privateKey=process.env.CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE?readFileSync(process.env.CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE):undefined
  if(!privateKey&&process.env.CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG!=='1')throw new Error('配置目录签名密钥，或仅在联调时显式允许未签名目录')
  const dataRoot=resolve(process.env.CAPABILITY_CENTER_ADMIN_DATA??'./.admin-data')
  const bindHost=process.env.CAPABILITY_CENTER_ADMIN_HOST??'127.0.0.1'
  const rawCatalogUrl=String(process.env.CAPABILITY_CENTER_CATALOG_URL??'').trim()
  const catalogUrl=rawCatalogUrl?normalizeServerUrl(rawCatalogUrl):undefined
  const store=new Store(dataRoot,{privateKey,catalogUrl})
  const server=createAdmin({store,token:process.env.CAPABILITY_CENTER_ADMIN_TOKEN})
  server.listen(Number(process.env.CAPABILITY_CENTER_ADMIN_PORT??8780),bindHost,()=>{
    const port=server.address().port
    const isWildcard=bindHost==='0.0.0.0'||bindHost==='::'
    const lan=isWildcard?lanIpv4():null
    const displayHost=lan??(isWildcard?'127.0.0.1':bindHost)
    const formatHost=h=>h.includes(':')?`[${h}]`:h
    const baseUrl=`http://${formatHost(displayHost)}:${port}/`
    const publicBaseUrl=catalogUrl??baseUrl
    const localBaseUrl=`http://127.0.0.1:${port}/`
    console.log(`Distribution URL: http://${formatHost(bindHost)}:${port}/`)
    if(lan)console.log(`局域网管理台地址: ${baseUrl}`)
    if(catalogUrl)console.log(`终端能力中心地址: ${catalogUrl}`)
    const [bootstrap]=store.platformPackages()
    if(bootstrap){
      const bootstrapUrl=`${publicBaseUrl}bootstrap/dsh-cc-bootstrap.tgz`
      const localBootstrapUrl=`${localBaseUrl}bootstrap/dsh-cc-bootstrap.tgz`
      const bootstrapFile=join(dataRoot,'bootstrap',bootstrap.name)
      console.log(`能力中心插件包地址（最新版 v${bootstrap.version}）: ${bootstrapUrl}`)
      if(publicBaseUrl!==localBaseUrl)console.log(`本机插件包地址: ${localBootstrapUrl}`)
      console.log(`能力中心插件包文件: ${bootstrapFile}`)
    }else{
      console.log(`提示: 未在 ${join(dataRoot,'bootstrap')} 下发现 dsh-cc-bootstrap-*.tgz 引导插件包`)
    }
  })
  const shutdown = () => {
    server.close(() => {
      try { store.close() } finally { process.exit(0) }
    })
    setTimeout(() => {
      try { store.close() } finally { process.exit(0) }
    }, 3000).unref()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
