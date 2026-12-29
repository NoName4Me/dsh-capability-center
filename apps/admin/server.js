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

async function callOpenAiChat({ baseUrl, model, apiKey, messages, maxTokens = 256, timeoutMs = 20_000 }) {
  const cleanBase = String(baseUrl ?? '').trim().replace(/\/+$/u, '')
  if (!cleanBase || !model) throw new Error('请先填写大模型接口地址与模型名称')
  const endpoint = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`
  const headers = { 'content-type': 'application/json' }
  if (typeof apiKey === 'string' && apiKey.trim() !== '') {
    headers.authorization = `Bearer ${apiKey.trim()}`
  }
  const started = Date.now()
  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.2,
        max_tokens: maxTokens,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    const reason = err?.name === 'TimeoutError' ? '请求超时（20 秒）' : String(err?.message ?? '网络连接失败')
    throw new Error(`大模型请求失败：${reason}`)
  }
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`大模型接口返回 ${response.status}：${text.slice(0, 180)}`)
  }
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error('大模型返回内容不是有效的 JSON')
  }
  const content = payload?.choices?.[0]?.message?.content
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('大模型未返回有效文本内容')
  }
  return { content: content.trim(), latencyMs: Date.now() - started }
}

function parseSuggestedTags(content, presets) {
  const cleaned = String(content ?? '').replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim()
  let parsed
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    const match = /\[[\s\S]*?\]/u.exec(cleaned)
    if (match) {
      try { parsed = JSON.parse(match[0]) } catch { parsed = null }
    }
  }
  const candidates = Array.isArray(parsed)
    ? parsed
    : cleaned.split(/[、,，\n]/u).map(s => s.replace(/^[-*\d.\s"'「」【】]+|["'「」【】\s]+$/gu, ''))
  const presetSet = new Set(presets)
  const result = []
  const seen = new Set()
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const tag = raw.trim()
    if (!tag || !presetSet.has(tag) || seen.has(tag)) continue
    seen.add(tag)
    result.push(tag)
    if (result.length >= 3) break
  }
  return result
}

function cleanSuggestedTrialPrompt(content) {
  return String(content ?? '')
    .replace(/^```(?:text|markdown|md)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .replace(/^[「“"'`]+|[」”"'`]+$/gu, '')
    .trim()
    .slice(0, 4000)
}
export function createAdmin({store,token,telemetryRateLimitMs=60_000,getSuggestedUrl}){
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
        const suggestedUrl=typeof getSuggestedUrl==='function'?getSuggestedUrl():undefined
        json(res,200,{
          schemaVersion:1,
          packages:store.platformPackages(),
          ...(store.catalogUrl?{catalogUrl:store.catalogUrl}:{}),
          ...(suggestedUrl?{suggestedUrl}:{}),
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
      if(req.method==='GET'&&path==='/api/admin/versions'){json(res,200,{versions:store.list(),audit:store.auditList(),stats:store.downloadStats(),overrides:store.getCapabilityOverridesObject()});return}
      if(req.method==='GET'&&path==='/api/admin/settings'){json(res,200,store.getPublicSettings());return}
      if(req.method==='POST'&&path==='/api/admin/settings'){
        const body=await readJson(req);json(res,200,store.updateSettings(body));return
      }
      if(req.method==='POST'&&path==='/api/admin/capability-metadata'){
        const body=await readJson(req);json(res,200,store.updateCapabilityMetadata(body?.id,body));return
      }
      if(req.method==='POST'&&path==='/api/admin/test-llm'){
        const body=await readJson(req)
        const saved=store.getRawSettings().llm
        const baseUrl=String(body?.baseUrl??saved.baseUrl??'').trim()
        const model=String(body?.model??saved.model??'').trim()
        const apiKey=typeof body?.apiKey==='string'&&body.apiKey.trim()!==''
          ?body.apiKey.trim()
          :(body?.clearApiKey===true?'':saved.apiKey)
        const { content, latencyMs }=await callOpenAiChat({
          baseUrl,
          model,
          apiKey,
          messages:[{ role:'user', content:'请只回复 OK' }],
          maxTokens:16,
        })
        json(res,200,{ ok:true, model, reply:content.slice(0,40), latencyMs });return
      }
      if(req.method==='POST'&&path==='/api/admin/scenario-tag'){
        const body=await readJson(req)
        if(body?.action==='rename'){
          json(res,200,store.renameScenarioTag(body?.oldTag,body?.newTag));return
        }
        if(body?.action==='delete'){
          json(res,200,store.deleteScenarioTag(body?.tag,{removeFromCapabilities:body?.removeFromCapabilities===true}));return
        }
        throw new Error('不支持的分类操作')
      }
      if(req.method==='POST'&&path==='/api/admin/suggest-tags'){
        const body=await readJson(req)
        const settings=store.getRawSettings()
        if(!settings.llm.enabled||!settings.llm.baseUrl||!settings.llm.model){
          throw new Error('请先在「系统设置」中启用并配置大模型')
        }
        const capId=typeof body?.id==='string'?body.id.trim():''
        const matched=capId?store.list().find(r=>r.id===capId)?.item:undefined
        const name=String(body?.name??matched?.name??capId).trim()
        const summary=String(body?.summary??matched?.summary??'').trim()
        const description=String(body?.description??matched?.description??'').trim()
        const usageSteps=Array.isArray(matched?.usage?.steps)?matched.usage.steps.join('；'):''
        if(!name&&!summary&&!description)throw new Error('缺少能力名称或简介，无法生成标签建议')
        const promptText=[
          `能力名称：${name}`,
          summary?`简介：${summary}`:'',
          description?`详细说明：${description}`:'',
          usageSteps?`使用方式：${usageSteps}`:'',
        ].filter(Boolean).join('\n')
        const { content }=await callOpenAiChat({
          baseUrl:settings.llm.baseUrl,
          model:settings.llm.model,
          apiKey:settings.llm.apiKey,
          messages:[
            {
              role:'system',
              content:`你是企业 AI 能力中心的分类助手。请根据能力信息，严格仅从以下标准业务分类中选择 1 到 3 个最贴合的标签：${JSON.stringify(settings.scenarioPresets)}。禁止编造、改写或输出列表之外的任何标签。只输出一个 JSON 字符串数组，不要包含任何解释。`,
            },
            { role:'user', content:promptText },
          ],
          maxTokens:128,
        })
        const tags=parseSuggestedTags(content,settings.scenarioPresets)
        if(tags.length===0)throw new Error('大模型未能从当前标准分类中匹配出有效标签，请检查分类列表或手动选择')
        json(res,200,{ tags, presets:settings.scenarioPresets, packageScenarios:matched?.scenarios??[] });return
      }
      if(req.method==='POST'&&path==='/api/admin/suggest-trial'){
        const body=await readJson(req)
        const settings=store.getRawSettings()
        if(!settings.llm.enabled||!settings.llm.baseUrl||!settings.llm.model){
          throw new Error('请先在「系统设置」中启用并配置大模型')
        }
        const capId=typeof body?.id==='string'?body.id.trim():''
        const matched=capId?store.list().find(r=>r.id===capId)?.item:undefined
        const name=String(body?.name??matched?.name??capId).trim()
        const summary=String(body?.summary??matched?.summary??'').trim()
        const description=String(body?.description??matched?.description??'').trim()
        const usageSteps=Array.isArray(matched?.usage?.steps)?matched.usage.steps.join('；'):''
        if(!name&&!summary&&!description)throw new Error('缺少能力名称或简介，无法生成试用提示词建议')
        const promptText=[
          `能力名称：${name}`,
          summary?`简介：${summary}`:'',
          description?`详细说明：${description}`:'',
          usageSteps?`使用方式：${usageSteps}`:'',
        ].filter(Boolean).join('\n')
        const { content }=await callOpenAiChat({
          baseUrl:settings.llm.baseUrl,
          model:settings.llm.model,
          apiKey:settings.llm.apiKey,
          messages:[
            {
              role:'system',
              content:[
                '你是企业 AI 能力中心的提示词撰写助手。当普通员工点击「去使用」时，系统会把这段提示词自动填入【员工的聊天输入框】，由【员工发送给 AI 助手】。',
                '请严格站在【员工本人（第一人称“我”）向 AI 助手（“你”）发指令】的视角撰写这段中文提示词，绝对不要写成 AI 助手的自我介绍或开场白（禁止出现“我可以帮你”“请先告诉我”等助手口吻）。',
                '要求：1）2~4 句话、简洁自然，面向普通非技术员工，不出现代码、命令、库名、参数或技术术语；2）开头请 AI 助手使用该能力协助“我”完成能力说明中真实支持的办公任务；3）结尾要求 AI 助手先向“我”询问要处理的文件、内容或具体目标，再开始执行；4）只输出提示词正文，不要加引号、标题或额外解释。',
                '参考风格：请使用「XX」能力帮助我处理本地办公文档，可以协助我完成……等常见任务。请先询问我要处理什么文件以及希望得到什么结果，再根据我的需求开始处理。',
              ].join('\n'),
            },
            { role:'user', content:promptText },
          ],
          maxTokens:320,
        })
        const prompt=cleanSuggestedTrialPrompt(content)
        if(!prompt)throw new Error('大模型未能生成有效的试用提示词，请稍后重试')
        json(res,200,{ prompt });return
      }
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
      if(req.method==='POST'&&path==='/api/admin/delete-version'){
        const body=await readJson(req);json(res,200,store.deleteVersion(body?.id,body?.version));return
      }
      if(req.method==='POST'&&path==='/api/admin/delete-versions'){
        const body=await readJson(req);json(res,200,store.deleteVersions(body?.id,body?.versions));return
      }
      if(req.method==='POST'&&path==='/api/admin/delete-capability'){
        const body=await readJson(req);json(res,200,store.deleteCapability(body?.id));return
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
  let suggestedUrl
  const server=createAdmin({store,token:process.env.CAPABILITY_CENTER_ADMIN_TOKEN,getSuggestedUrl:()=>suggestedUrl})
  server.listen(Number(process.env.CAPABILITY_CENTER_ADMIN_PORT??8780),bindHost,()=>{
    const port=server.address().port
    const isWildcard=bindHost==='0.0.0.0'||bindHost==='::'
    const lan=isWildcard?lanIpv4():null
    const displayHost=lan??(isWildcard?'127.0.0.1':bindHost)
    const formatHost=h=>h.includes(':')?`[${h}]`:h
    const baseUrl=`http://${formatHost(displayHost)}:${port}/`
    const isLoopbackHost=displayHost==='127.0.0.1'||displayHost==='localhost'||displayHost==='::1'
    suggestedUrl=isLoopbackHost?undefined:baseUrl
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
