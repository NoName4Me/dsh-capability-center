import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  readFile,
  rm,
} from 'node:fs/promises'
import http from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { requestBounded } from '../apps/dsh-plugin/bootstrap/lib/http-transport.js'
import {
  dist,
  python,
  root,
  sha256,
  tempRoot,
} from './helpers.js'

const runFile = promisify(execFile)

test('packaged OCR recognizes the bilingual fixture using its local runtime', async () => {
  const temp = await tempRoot('capability-center-ocr-')
  try {
    await runFile(python, [
      '-m', 'tarfile', '-e', join(dist, 'packages', 'dsh-cc-offline-ocr-1.0.0.tgz'), temp,
    ])
    const bundle = join(temp, 'package')
    const { stdout } = await runFile(process.execPath, [
      join(bundle, 'cli.js'), join(bundle, 'fixture.png'),
    ], { cwd: temp, timeout: 20_000 })
    const result = JSON.parse(stdout)
    assert.match(result.text.replace(/\s+/gu, ''), /离线文字识别OCR2026Invoice12345/u)
    assert.equal(result.page, 1)
    assert.ok(result.words.some(word => word.text === 'Invoice' && word.width > 0 && word.confidence >= 0))
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('GenUI offline plugin preserves the DSH bundle and excludes registry dependencies', async () => {
  const catalog = JSON.parse(await readFile(join(dist, 'catalog.json'), 'utf8'))
  const item = catalog.items.find(candidate => candidate.id === 'genui')
  assert.equal(item.install.packageName, 'dsh-cc-genui')
  const archive = join(dist, item.artifact.path)
  assert.equal(sha256(await readFile(archive)), item.artifact.sha256)
  const { stdout } = await runFile('tar', ['-xOf', archive, 'package/package.json'])
  const manifest = JSON.parse(stdout)
  assert.equal(manifest.name, item.install.packageName)
  assert.equal(manifest.version, item.version)
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'scripts', 'packageManager']) {
    assert.equal(manifest[field], undefined)
  }
  const { stdout: entries } = await runFile('tar', ['-tzf', archive])
  const files = new Set(entries.trim().split(/\r?\n/u))
  for (const path of [
    manifest.dsh.bundle.patch, ...Object.values(manifest.exports),
    './lib/assets/mermaid.js', './lib/assets/echarts-full.js', './LICENSE', './THIRD_PARTY_NOTICES.md',
  ]) {
    assert.ok(files.has(`package/${path.replace(/^\.\//u, '')}`), path)
  }
  const { stdout: hostCode } = await runFile('tar', ['-xOf', archive, 'package/lib/index.js'])
  assert.match(hostCode, /const ASSET_ROUTE_PATH = "\/plugins\/dsh-cc-genui\/assets";/u)
  assert.match(hostCode, /pathname\.slice\(ASSET_ROUTE_PATH\.length\)/u)
  assert.doesNotMatch(hostCode, /pathname\.slice\(40\)/u)
})

test('Node 24 core HTTP transport completes a 64 KiB close/FIN response without global fetch', async () => {
  const payload = Buffer.alloc(64 * 1024, 0x61)
  const sockets = new Set()
  const server = http.createServer((_req, res) => {
    res.setHeader('content-length', String(payload.byteLength))
    res.setHeader('connection', 'close')
    res.end(payload)
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise(resolveReady => server.listen(0, '127.0.0.1', resolveReady))
  try {
    const received = await requestBounded(`http://127.0.0.1:${server.address().port}/payload`, {
      maxBytes: 128 * 1024,
      timeoutMs: 5_000,
    })
    assert.equal(received.bytes, payload.byteLength)
    const sources = await Promise.all([
      readFile(join(root, 'apps', 'dsh-plugin', 'bootstrap', 'lib', 'http-transport.js'), 'utf8'),
      readFile(join(root, 'apps', 'dsh-plugin', 'core', 'lib', 'installers.js'), 'utf8'),
    ])
    assert.doesNotMatch(sources.join('\n'), /\bglobalThis\.fetch\b|\bfetch\s*\(/u)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolveClosed => server.close(resolveClosed))
  }
})

