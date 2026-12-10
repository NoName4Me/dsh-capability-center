import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateRawSync, crc32 as nativeCrc32 } from 'node:zlib'
import { readZip as readCoreZip } from '../apps/dsh-plugin/core/lib/archive.js'
import { readZip as readBootstrapZip, zipFingerprint } from '../apps/dsh-plugin/bootstrap/lib/archive.js'
import { CoreService } from '../apps/dsh-plugin/core/service.js'
import { zipFiles } from '../packages/capability-sdk/pack.js'

function buildRawZipWithDuplicateCaseEntries() {
  const names = ['Foo.txt', 'foo.txt']
  const data = Buffer.from('hello')
  const checksum = nativeCrc32(data) >>> 0
  const compressed = deflateRawSync(data)
  const local = []
  const central = []
  let offset = 0
  let cdSize = 0
  for (const nameStr of names) {
    const name = Buffer.from(nameStr)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(8, 8)
    lh.writeUInt32LE(checksum, 14)
    lh.writeUInt32LE(compressed.length, 18)
    lh.writeUInt32LE(data.length, 22)
    lh.writeUInt16LE(name.length, 26)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(8, 10)
    ch.writeUInt32LE(checksum, 16)
    ch.writeUInt32LE(compressed.length, 20)
    ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(name.length, 28)
    ch.writeUInt32LE(offset, 42)
    local.push(lh, name, compressed)
    central.push(ch, name)
    offset += lh.length + name.length + compressed.length
    cdSize += ch.length + name.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(names.length, 8)
  end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(cdSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}

test('core 与 bootstrap archive 均使用原生 CRC32 且同样拒绝大小写重复路径', () => {
  const payload = Buffer.alloc(256 * 1024, 0x61)
  const zip = zipFiles(new Map([['a/payload.bin', payload], ['b/meta.txt', Buffer.from('ok')]]))

  const coreFiles = readCoreZip(zip)
  const bootFiles = readBootstrapZip(zip)
  assert.deepEqual(coreFiles.get('a/payload.bin'), payload)
  assert.deepEqual(bootFiles.get('a/payload.bin'), payload)
  assert.equal(zipFingerprint(coreFiles), zipFingerprint(bootFiles))

  const dupZip = buildRawZipWithDuplicateCaseEntries()
  assert.throws(() => readCoreZip(dupZip), /重复路径/u)
  assert.throws(() => readBootstrapZip(dupZip), /重复路径/u)
})

test('CoreService 限制 operations 缓存大小并保留运行中的操作', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cc-ops-'))
  try {
    const service = new CoreService({}, { version: '1.0.2', dataRoot: dir, dshHome: dir, http: {} })
    await mkdir(dir, { recursive: true })
    await service.ledger.open()
    for (let i = 0; i < 250; i += 1) {
      service.operations.set(`op-${i}`, {
        id: `op-${i}`,
        action: 'diagnose',
        itemId: 'item-a',
        status: i === 10 ? 'running' : 'ready',
        phase: 'done',
        progress: 1,
        logs: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    }
    service.pruneOperations(200)
    assert.equal(service.operations.size, 200)
    assert.ok(service.operations.has('op-10'), 'running operation must never be evicted')
    assert.ok(!service.operations.has('op-0'), 'oldest terminal operation should be evicted')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('CoreService 静态页面支持 ETag 与 304 Not Modified', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cc-static-'))
  try {
    const service = new CoreService({}, { version: '1.0.2', dataRoot: dir, dshHome: dir, http: {} })
    const makeRes = () => {
      const headers = new Map()
      return {
        statusCode: 0,
        headers,
        body: null,
        setHeader(k, v) { headers.set(k.toLowerCase(), v) },
        end(b) { this.body = b ?? null },
      }
    }
    const res1 = makeRes()
    await service.handle({ method: 'GET', headers: {} }, res1, '/index.html', new URL('http://localhost/dsh-cc/index.html'))
    assert.equal(res1.statusCode, 200, String(res1.body))
    const etag = res1.headers.get('etag')
    assert.ok(etag)

    const res2 = makeRes()
    await service.handle(
      { method: 'GET', headers: { 'if-none-match': etag } },
      res2,
      '/index.html',
      new URL('http://localhost/dsh-cc/index.html'),
    )
    assert.equal(res2.statusCode, 304)
    assert.equal(res2.body, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
