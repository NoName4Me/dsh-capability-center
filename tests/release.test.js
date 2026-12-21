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
      '-m', 'tarfile', '-e', join(dist, 'packages', 'dsh-cc-offline-ocr-1.0.2.tgz'), temp,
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

