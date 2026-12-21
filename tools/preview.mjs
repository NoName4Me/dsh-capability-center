import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { readZip } from '../packages/protocol/archive.js'
import { normalizeServerUrl } from '../packages/protocol/manifest.js'

const prefix = '/dsh-cc'
const host = '127.0.0.1'
const port = Number(process.env.CAPABILITY_CENTER_PREVIEW_PORT ?? 4173)
const readProjectFile = path => readFile(new URL(path, import.meta.url))

async function previewFeedbackEmail() {
  let value = String(process.env.CAPABILITY_CENTER_FEEDBACK_EMAIL ?? '').trim()
  if (value === '') {
    try {
      const env = await readFile(new URL('../.env', import.meta.url), 'utf8')
      for (const line of env.split(/\r?\n/u)) {
        const match = /^\s*CAPABILITY_CENTER_FEEDBACK_EMAIL\s*=\s*(.*)\s*$/u.exec(line)
        if (match === null) continue
        value = match[1].replace(/^(['"])(.*)\1$/u, '$2').trim()
        break
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return value !== '' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value)
    ? value
    : undefined
}

const { version } = JSON.parse(await readProjectFile('../apps/dsh-plugin/core/manifest.json'))
const core = { activeVersion: version, version }
const uploadEntries = readZip(await readProjectFile(
  `../dist/capabilities/center/dsh-cc-core-${version}.upload.zip`,
))
const coreZipBytes = uploadEntries.get(`payload/dsh-cc-core-${version}.zip`)
if (!coreZipBytes) throw new Error(`上传包中缺少 payload/dsh-cc-core-${version}.zip`)
const pages = readZip(coreZipBytes)
const catalogBase = normalizeServerUrl(process.env.CAPABILITY_CENTER_CATALOG_URL || 'http://127.0.0.1:8780/')
const catalogUrl = new URL('catalog.json', catalogBase)
const feedbackEmail = await previewFeedbackEmail()
const json = 'application/json; charset=utf-8'
const routes = new Map([
  [prefix + '/', ['text/html; charset=utf-8', pages.get('page/index.html')]],
  [prefix + '/styles.css', ['text/css; charset=utf-8', pages.get('page/styles.css')]],
  [prefix + '/app.js', ['text/javascript; charset=utf-8', pages.get('page/app.js')]],
  [prefix + '/icon.svg', ['image/svg+xml', pages.get('page/icon.svg')]],
  [prefix + '/api/core/status', [json, JSON.stringify(core)]],
  [prefix + '/api/config', [json, JSON.stringify(
    feedbackEmail === undefined ? {} : { feedbackEmail },
  )]],
])

createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': json })
    res.end(JSON.stringify({ message: '请在 DSH 内执行此操作。' }))
    return
  }

  const path = new URL(req.url, `http://${host}`).pathname
  if (path === '/' || path === prefix) {
    res.writeHead(302, { location: prefix + '/' }).end()
    return
  }
  if (path === prefix + '/api/status') {
    let catalog
    try {
      const response = await fetch(catalogUrl, { signal: AbortSignal.timeout(3000) })
      if (response.ok) catalog = await response.json()
    } catch {
      // The UI can still be previewed while the admin service is offline.
    }
    res.writeHead(200, { 'content-type': json, 'cache-control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify({
      catalog, core, online: Boolean(catalog), preview: true, localStates: {},
    }))
    return
  }
  const route = routes.get(path)
  if (!route) {
    res.writeHead(404).end()
    return
  }
  const [contentType, body] = route
  res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' })
  res.end(req.method === 'HEAD' ? undefined : body)
}).listen(port, host, function () {
  console.log(`能力中心本地预览 http://${host}:${this.address().port}${prefix}/`)
})
