import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_IMPORT_ZIP_BYTES } from './external-skills.js'
import { CapabilityError, normalizeServerUrl } from '../../../../packages/protocol/manifest.js'

const ENGINE_LIB_ROOT = dirname(fileURLToPath(import.meta.url))
const PACKAGED_PAGE_ROOT = join(dirname(dirname(ENGINE_LIB_ROOT)), 'page')
const SOURCE_PAGE_ROOT = join(dirname(ENGINE_LIB_ROOT), 'page')
const PAGE_ROOT = existsSync(join(PACKAGED_PAGE_ROOT, 'index.html'))
  ? PACKAGED_PAGE_ROOT
  : SOURCE_PAGE_ROOT
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
])

const staticCache = new Map()

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function bodyJson(req, maxBytes = 32 * 1024) {
  const essence = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (essence !== 'application/json') {
    throw Object.assign(new Error('Content-Type 必须是 application/json。'), { status: 415 })
  }
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > maxBytes) throw Object.assign(new Error('请求体过大。'), { status: 413 })
    chunks.push(Buffer.from(chunk))
  }
  let value
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
    throw Object.assign(new Error('请求体必须是 JSON 对象。'), { status: 400 })
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw Object.assign(new Error('请求体必须是 JSON 对象。'), { status: 400 })
  }
  return value
}

async function bodyBinary(req, maxBytes) {
  const essence = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (essence !== '' && !['application/zip', 'application/x-zip-compressed', 'application/octet-stream'].includes(essence)) {
    throw Object.assign(new Error('Content-Type 必须是 application/zip 或 application/octet-stream。'), { status: 415 })
  }
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > maxBytes) {
      throw Object.assign(new CapabilityError('archive-too-large', '本地技能 ZIP 大小不能超过 20 MiB。'), { status: 413 })
    }
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value))
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(body.byteLength))
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(body)
}

async function readStaticEntry(file, devDistributionUrl) {
  const filePath = join(PAGE_ROOT, file)
  const cacheKey = `${filePath}|${devDistributionUrl ?? ''}`
  const cached = staticCache.get(cacheKey)
  if (cached) return cached
  let body = await readFile(filePath)
  if (file === 'index.html' && typeof devDistributionUrl === 'string') {
    const meta = `<meta name="dsh-cc-dev-distribution-url" content="${
      devDistributionUrl
        .replaceAll('&', '&amp;')
        .replaceAll('"', '&quot;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
    }">`
    body = Buffer.from(body.toString('utf8').replace('</head>', `  ${meta}\n</head>`))
  }
  const etag = `"${createHash('sha256').update(body).digest('hex')}"`
  const entry = { body, etag }
  if (staticCache.size >= 32) staticCache.clear()
  staticCache.set(cacheKey, entry)
  return entry
}

export async function routeCoreRequest(service, req, res, route, url) {
  try {
    if (route === '/api/core/status') {
      sendJson(res, 200, await service.coreStatus())
      return true
    }
    if (route === '/api/center/check') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const server = url.searchParams.get('server') ?? service.catalogSync.source
      sendJson(res, 200, await service.checkCenterUpdate(server, { force: true }))
      return true
    }
    if (route === '/api/center/upgrade-bootstrap') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req)
      const prepared = await service.prepareBootstrapUpgrade(body.serverUrl, body.version)
      res.once?.('finish', () => {
        setTimeout(() => {
          void prepared.apply()
        }, 120).unref?.()
      })
      sendJson(res, 202, {
        upgrading: true,
        version: prepared.version,
        packageUrl: prepared.packageUrl,
      })
      return true
    }
    if (route === '/api/config') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const configuredUrl = String(process.env.CAPABILITY_CENTER_CATALOG_URL ?? '').trim()
      const catalogUrl = configuredUrl
        ? normalizeServerUrl(configuredUrl)
        : (service.defaultCatalogUrl || service.devDistributionUrl)
      sendJson(res, 200, {
        feedbackEmail: service.feedbackEmail,
        catalogUrl,
      })
      return true
    }
    if (route === '/api/ai-search') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once?.('close', abort)
      try {
        const body = await bodyJson(req)
        const result = await service.aiSearch(body, controller.signal)
        if (!controller.signal.aborted) sendJson(res, 200, result)
      } catch (error) {
        if (!controller.signal.aborted) throw error
      } finally {
        res.off?.('close', abort)
      }
      return true
    }
    if (route === '/api/updates') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      sendJson(res, 200, await service.updateSummary(
        url.searchParams.get('offline') === '1' ? '' : (url.searchParams.get('server') ?? service.catalogSync.source),
        { force: false },
      ))
      return true
    }
    if (route === '/api/updates/read') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req)
      if (!Array.isArray(body.ids) || body.ids.length > 100
        || !body.ids.every(id => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id))) {
        throw new CapabilityError('invalid-ids', '无效能力 ID。')
      }
      await service.catalogSync.markRead(body.serverUrl, body.ids)
      sendJson(res, 200, await service.updateSummary(body.serverUrl, { force: false, configure: false }))
      return true
    }
    if (route === '/api/refresh-state') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      sendJson(res, 200, await service.refreshState(url.searchParams.get('itemId') ?? undefined))
      return true
    }
    if (route === '/api/catalog/reset-cache') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req)
      if (body.confirm !== true) {
        throw Object.assign(new CapabilityError('confirm-required', '重置目录缓存需要明确确认。'), { status: 400 })
      }
      sendJson(res, 200, await service.resetCatalogCache(body.serverUrl))
      return true
    }
    if (route === '/api/status') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      sendJson(res, 200, await service.inspect(
        url.searchParams.get('offline') === '1' ? '' : (url.searchParams.get('server') ?? service.catalogSync.source),
        { force: url.searchParams.get('force') === '1' },
      ))
      return true
    }
    if (route === '/api/storage') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      sendJson(res, 200, await service.storageUsage())
      return true
    }
    if (route === '/api/storage/gc') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      sendJson(res, 200, await service.runStorageGc())
      return true
    }
    if (route === '/api/diagnostics') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      sendJson(res, 200, await service.diagnosticsReport())
      return true
    }
    if (route === '/api/profile/export') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      sendJson(res, 200, service.exportProfileBackup())
      return true
    }
    if (route === '/api/profile/restore') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req, 256 * 1024)
      const backup = body.backup ?? body
      const result = await service.restoreProfileBackup(backup, {
        serverUrl: body.serverUrl,
        dryRun: body.dryRun === true,
        force: body.force === true,
      })
      sendJson(res, 200, result)
      return true
    }
    if (route === '/api/external-skills') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      sendJson(res, 200, { skills: await service.listExternalSkills() })
      return true
    }
    if (route === '/api/external-skills/content') {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      sendJson(res, 200, await service.readExternalSkill(url.searchParams.get('id') ?? ''))
      return true
    }
    if (route === '/api/external-skills/toggle') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req)
      const skills = await service.setExternalSkillEnabled(body.id, body.enabled)
      sendJson(res, 200, { skills })
      return true
    }
    if (route === '/api/external-skills/delete') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req)
      const skills = await service.deleteExternalSkill(body.id, body.confirm === true)
      sendJson(res, 200, { skills })
      return true
    }
    if (route === '/api/external-skills/import') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const bytes = await bodyBinary(req, MAX_IMPORT_ZIP_BYTES)
      const fileName = url.searchParams.get('fileName') ?? ''
      const overwriteParam = url.searchParams.get('overwrite')
      const overwrite = overwriteParam === '1' || overwriteParam === 'true'
      sendJson(res, 200, await service.importExternalSkillZip(bytes, { fileName, overwrite }))
      return true
    }
    if (route.startsWith('/api/operations/')) {
      if (req.method !== 'GET') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const tail = route.slice('/api/operations/'.length)
      if (tail.endsWith('/stream')) {
        const id = tail.slice(0, -'/stream'.length)
        if (!/^[0-9a-f-]{36}$/u.test(id)) throw new CapabilityError('unknown-operation', '操作 ID 无效。')
        const initial = service.getOperation(id)
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream; charset=utf-8')
        res.setHeader('cache-control', 'no-cache')
        res.setHeader('connection', 'keep-alive')
        res.setHeader('x-accel-buffering', 'no')
        res.setHeader('x-content-type-options', 'nosniff')
        res.write(`data: ${JSON.stringify({ operation: initial })}\n\n`)
        if (initial.terminal) {
          res.end()
          return true
        }
        let closed = false
        let unsubscribe = () => {}
        const cleanup = () => {
          if (closed) return
          closed = true
          unsubscribe()
          req.off?.('close', cleanup)
          res.off?.('close', cleanup)
        }
        unsubscribe = service.subscribeOperation(id, snapshot => {
          if (closed) return
          res.write(`data: ${JSON.stringify({ operation: snapshot })}\n\n`)
          if (snapshot.terminal) {
            cleanup()
            res.end()
          }
        })
        req.once?.('close', cleanup)
        res.once?.('close', cleanup)
        return true
      }
      if (!/^[0-9a-f-]{36}$/u.test(tail)) throw new CapabilityError('unknown-operation', '操作 ID 无效。')
      sendJson(res, 200, { operation: service.getOperation(tail) })
      return true
    }
    if (route === '/api/recovery/resolve') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req)
      if (body.confirm !== true) {
        throw Object.assign(new CapabilityError('confirm-required', '请确认解除恢复锁定。'), { status: 400 })
      }
      sendJson(res, 200, await service.resolveRecovery())
      return true
    }
    if (route === '/api/actions/switch-version') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req)
      const operation = service.startAction(body.serverUrl, body.itemId, 'switch-version', {
        targetVersion: body.targetVersion,
        confirm: body.confirm === true,
        force: body.force === true,
      })
      sendJson(res, 202, { operation })
      return true
    }
    if (route === '/api/actions/install' || route === '/api/actions/update'
      || route === '/api/actions/uninstall' || route === '/api/actions/diagnose'
      || route === '/api/actions/enable' || route === '/api/actions/disable') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req)
      const action = route.slice('/api/actions/'.length)
      const operation = service.startAction(body.serverUrl, body.itemId, action, {
        force: body.force === true,
      })
      sendJson(res, 202, { operation })
      return true
    }
    if (route === '/api/trials/prepare') {
      if (req.method !== 'POST') throw Object.assign(new Error('Method not allowed'), { status: 405 })
      const body = await bodyJson(req)
      const origin = String(req.headers.origin ?? `http://${req.headers.host ?? 'localhost'}`)
      const prepared = await service.prepareTrial(
        body.serverUrl,
        body.itemId,
        body.requestId,
        body.source,
        origin,
      )
      sendJson(res, 200, prepared)
      return true
    }
    if (route.startsWith('/api/')) {
      sendJson(res, 404, { code: 'not-found', message: 'API 路径不存在。' })
      return true
    }
    if (STATIC.has(route)) {
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.statusCode = 405
        res.setHeader('allow', 'GET, HEAD')
        res.end()
        return true
      }
      const [file, type] = STATIC.get(route)
      const { body, etag } = await readStaticEntry(
        file,
        file === 'index.html' ? service.devDistributionUrl : undefined,
      )
      if (req.headers['if-none-match'] === etag) {
        res.statusCode = 304
        res.setHeader('etag', etag)
        res.setHeader('cache-control', 'no-cache')
        res.end()
        return true
      }
      res.statusCode = 200
      res.setHeader('content-type', type)
      res.setHeader('etag', etag)
      res.setHeader('cache-control', 'no-cache')
      res.setHeader('content-length', String(body.byteLength))
      res.setHeader('content-security-policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
        + "connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'")
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('referrer-policy', 'no-referrer')
      if (req.method === 'HEAD') res.end()
      else res.end(body)
      return true
    }
    return false
  } catch (error) {
    const status = Number(error?.status)
    sendJson(res, Number.isInteger(status) && status >= 400 && status < 600 ? status : 500, {
      code: error?.code ?? 'internal-error',
      message: messageOf(error),
      details: error?.details,
    })
    return true
  }
}
