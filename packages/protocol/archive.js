import { createHash } from 'node:crypto'
import { crc32 as nativeCrc32, gunzipSync, gzipSync, inflateRawSync } from 'node:zlib'

const MAX_FILES = 512
const MAX_UNPACKED_BYTES = 48 * 1024 * 1024
const MAX_FILE_BYTES = 12 * 1024 * 1024
const MAX_TAR_PAX_BYTES = 64 * 1024

export class ArchiveError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ArchiveError'
    this.code = code
  }
}

export function safeRelativePath(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 300
    && !value.includes('\\')
    && !value.includes('\0')
    && !value.startsWith('/')
    && !/^[a-zA-Z]:/u.test(value)
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

const CRC32_TABLE = typeof nativeCrc32 === 'function'
  ? null
  : Array.from({ length: 256 }, (_, index) => {
      let crc = index
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
      return crc >>> 0
    })

function crc32(buffer) {
  if (typeof nativeCrc32 === 'function') return nativeCrc32(buffer) >>> 0
  let crc = 0xffffffff
  for (const byte of buffer) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

function entriesOf(bytes, maxFileBytes, maxUnpackedBytes, maxFiles) {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new ArchiveError('invalid-archive', '制品不是 ZIP 格式。')
  }
  let eocd = -1
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index -= 1) {
    if (bytes.readUInt32LE(index) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd < 0) throw new ArchiveError('invalid-archive', 'ZIP 缺少中央目录。')
  const count = bytes.readUInt16LE(eocd + 10)
  const directorySize = bytes.readUInt32LE(eocd + 12)
  const directoryOffset = bytes.readUInt32LE(eocd + 16)
  if (count === 0 || count > maxFiles || directoryOffset + directorySize > bytes.length) {
    throw new ArchiveError('invalid-archive', 'ZIP 文件数量或中央目录越界。')
  }
  const result = []
  const names = new Set()
  let cursor = directoryOffset
  let unpacked = 0
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new ArchiveError('invalid-archive', 'ZIP 中央目录损坏。')
    }
    const madeBy = bytes.readUInt16LE(cursor + 4)
    const flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10)
    const checksum = bytes.readUInt32LE(cursor + 16)
    const compressedSize = bytes.readUInt32LE(cursor + 20)
    const size = bytes.readUInt32LE(cursor + 24)
    const nameLength = bytes.readUInt16LE(cursor + 28)
    const extraLength = bytes.readUInt16LE(cursor + 30)
    const commentLength = bytes.readUInt16LE(cursor + 32)
    const externalAttributes = bytes.readUInt32LE(cursor + 38)
    const localOffset = bytes.readUInt32LE(cursor + 42)
    if ((flags & 1) !== 0 || ![0, 8].includes(method)) {
      throw new ArchiveError('invalid-archive', 'ZIP 使用了加密或不支持的压缩方式。')
    }
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    if ((madeBy >>> 8) === 3 && ((externalAttributes >>> 16) & 0o170000) === 0o120000) {
      throw new ArchiveError('unsafe-archive', `ZIP 包含符号链接：${name}`)
    }
    if (!name || (!name.endsWith('/') && !safeRelativePath(name))
      || (name.endsWith('/') && !safeRelativePath(name.slice(0, -1)))) {
      throw new ArchiveError('unsafe-archive', `ZIP 包含不安全路径：${name}`)
    }
    if (names.has(name.toLowerCase())) throw new ArchiveError('invalid-archive', `ZIP 包含重复路径：${name}`)
    names.add(name.toLowerCase())
    if (size > maxFileBytes) throw new ArchiveError('archive-too-large', `ZIP 文件过大：${name}`)
    unpacked += size
    if (unpacked > maxUnpackedBytes) throw new ArchiveError('archive-too-large', 'ZIP 解压后体积过大。')
    result.push({ name, method, checksum, compressedSize, size, localOffset })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return result
}

export function readZip(bytes, { maxFileBytes = MAX_FILE_BYTES, maxUnpackedBytes = MAX_UNPACKED_BYTES, maxFiles = MAX_FILES } = {}) {
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) {
    throw new ArchiveError('invalid-archive', 'ZIP 单文件上限无效。')
  }
  const files = new Map()
  for (const entry of entriesOf(bytes, maxFileBytes, maxUnpackedBytes, maxFiles)) {
    if (entry.name.endsWith('/')) continue
    const offset = entry.localOffset
    if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== 0x04034b50) {
      throw new ArchiveError('invalid-archive', `ZIP 本地头损坏：${entry.name}`)
    }
    const nameLength = bytes.readUInt16LE(offset + 26)
    const extraLength = bytes.readUInt16LE(offset + 28)
    const start = offset + 30 + nameLength + extraLength
    const end = start + entry.compressedSize
    if (end > bytes.length) throw new ArchiveError('invalid-archive', `ZIP 数据越界：${entry.name}`)
    const compressed = bytes.subarray(start, end)
    let content
    try {
      content = entry.size === 0
        ? Buffer.alloc(0)
        : entry.method === 0
          ? Buffer.from(compressed)
          : inflateRawSync(compressed, { maxOutputLength: entry.size })
    } catch {
      throw new ArchiveError('invalid-archive', `ZIP 解压失败：${entry.name}`)
    }
    if (content.byteLength !== entry.size || crc32(content) !== entry.checksum) {
      throw new ArchiveError('invalid-archive', `ZIP 校验失败：${entry.name}`)
    }
    files.set(entry.name, content)
  }
  return files
}

export function zipFingerprint(files) {
  const hash = createHash('sha256')
  for (const [name, content] of [...files].sort(([left], [right]) => left.localeCompare(right))) {
    hash.update(name)
    hash.update('\0')
    hash.update(content)
    hash.update('\0')
  }
  return hash.digest('hex')
}

function parsePaxRecords(buf) {
  const records = Object.create(null)
  let pos = 0
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos)
    if (sp <= pos) throw new ArchiveError('invalid-archive', '无效 tar PAX 扩展头')
    const lenStr = buf.subarray(pos, sp).toString('ascii')
    if (!/^[1-9]\d*$/.test(lenStr)) throw new ArchiveError('invalid-archive', '无效 tar PAX 长度')
    const recLen = Number(lenStr)
    const end = pos + recLen
    if (!Number.isSafeInteger(recLen) || end > buf.length || end <= sp + 1 || buf[end - 1] !== 0x0a) {
      throw new ArchiveError('invalid-archive', '无效 tar PAX 记录')
    }
    const eq = buf.indexOf(0x3d, sp + 1)
    if (eq > sp + 1 && eq < end - 1) {
      const key = buf.subarray(sp + 1, eq).toString('utf8')
      if (key === 'path' || key === 'size') {
        records[key] = buf.subarray(eq + 1, end - 1).toString('utf8')
      }
    }
    pos = end
  }
  return records
}

function parseTarHeaderSize(header) {
  if ((header[124] & 0x80) !== 0) {
    if ((header[124] & 0x40) !== 0) throw new ArchiveError('invalid-archive', '无效 tar 长度')
    let value = header[124] & 0x7f
    for (let i = 125; i < 136; i += 1) {
      value = value * 256 + header[i]
      if (!Number.isSafeInteger(value)) throw new ArchiveError('invalid-archive', '无效 tar 长度')
    }
    return value
  }
  const raw = header.subarray(124, 136).toString('utf8').split('\0')[0].trim()
  if (!/^[0-7]+$/.test(raw)) throw new ArchiveError('invalid-archive', '无效 tar 长度')
  return parseInt(raw, 8)
}

export function parseTarGz(bytes, { maxUnpackedBytes = 512 * 1024 * 1024 } = {}) {
  let tar
  try {
    tar = gunzipSync(bytes, { maxOutputLength: maxUnpackedBytes })
  } catch (error) {
    throw new ArchiveError(
      'archive-too-large',
      `解压后的 tar 制品失败或超过 ${Math.round(maxUnpackedBytes / 1024 / 1024)} MiB：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const entries = []
  let globalPax = null
  let nextPax = null
  let nextLongName = null

  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(x => x === 0)) break
    const field = (a, b) => header.subarray(a, b).toString('utf8').split('\0')[0]
    const name = field(0, 100)
    const prefix = field(345, 500)
    const ustarPath = prefix ? `${prefix}/${name}` : name
    const type = field(156, 157)
    const headerSize = parseTarHeaderSize(header)
    const start = offset + 512

    if (type === 'x' || type === 'g' || type === 'L') {
      if (!Number.isSafeInteger(headerSize) || headerSize > MAX_TAR_PAX_BYTES || start + headerSize > tar.length) {
        throw new ArchiveError('invalid-archive', '无效 tar 扩展头长度')
      }
      const payload = tar.subarray(start, start + headerSize)
      if (type === 'x') {
        nextPax = Object.assign(nextPax ?? Object.create(null), parsePaxRecords(payload))
      } else if (type === 'g') {
        globalPax = Object.assign(globalPax ?? Object.create(null), parsePaxRecords(payload))
      } else {
        nextLongName = payload.toString('utf8').replace(/\0+$/, '')
      }
      offset = start + Math.ceil(headerSize / 512) * 512
      continue
    }

    const pax = nextPax || globalPax ? { ...(globalPax ?? {}), ...(nextPax ?? {}) } : null
    const longName = nextLongName
    nextPax = null
    nextLongName = null

    let size = headerSize
    if (pax?.size !== undefined) {
      if (!/^\d+$/.test(pax.size)) throw new ArchiveError('invalid-archive', '无效 tar 长度')
      size = Number(pax.size)
    }
    if (!Number.isSafeInteger(size) || start + size > tar.length) {
      throw new ArchiveError('invalid-archive', 'tar 条目长度越界')
    }

    const path = pax?.path ?? longName ?? ustarPath
    const body = type === '5' ? Buffer.alloc(0) : tar.subarray(start, start + size)
    entries.push({ path, type, size, body })
    offset = start + Math.ceil(size / 512) * 512
  }
  return entries
}

function buildUstarHeader(filePath, size, { mode = 0o644, mtime = 0 } = {}) {
  const header = Buffer.alloc(512, 0)
  let name = filePath
  let prefix = ''
  if (Buffer.byteLength(name, 'utf8') > 100) {
    const slash = filePath.lastIndexOf('/')
    if (slash <= 0) throw new ArchiveError('unsafe-archive', `tar 路径过长：${filePath}`)
    prefix = filePath.slice(0, slash)
    name = filePath.slice(slash + 1)
    if (Buffer.byteLength(name, 'utf8') > 100 || Buffer.byteLength(prefix, 'utf8') > 155) {
      throw new ArchiveError('unsafe-archive', `tar 路径过长：${filePath}`)
    }
  }
  header.write(name, 0, 100, 'utf8')
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  if (!Number.isSafeInteger(size) || size < 0 || size > 0o77777777777) {
    throw new ArchiveError('invalid-archive', 'tar 条目大小无效')
  }
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write(`${Math.max(0, Math.floor(mtime)).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  if (prefix) header.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += header[i]
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

export function patchTarGzFiles(bytes, updates, { maxUnpackedBytes = 512 * 1024 * 1024 } = {}) {
  const replaceMap = new Map()
  for (const [rawPath, rawBody] of updates instanceof Map ? updates : Object.entries(updates ?? {})) {
    const normalized = String(rawPath).replace(/^\.\//u, '')
    if (!safeRelativePath(normalized)) {
      throw new ArchiveError('unsafe-archive', `tar 写入路径不安全：${rawPath}`)
    }
    replaceMap.set(normalized, Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody))
  }
  if (replaceMap.size === 0) return Buffer.from(bytes)

  let tar
  try {
    tar = gunzipSync(bytes, { maxOutputLength: maxUnpackedBytes })
  } catch (error) {
    throw new ArchiveError(
      'archive-too-large',
      `解压后的 tar 制品失败或超过 ${Math.round(maxUnpackedBytes / 1024 / 1024)} MiB：${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const chunks = []
  let globalPax = null
  let nextPax = null
  let nextLongName = null
  let pendingHeaderStart = null

  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(x => x === 0)) break
    const field = (a, b) => header.subarray(a, b).toString('utf8').split('\0')[0]
    const name = field(0, 100)
    const prefix = field(345, 500)
    const ustarPath = prefix ? `${prefix}/${name}` : name
    const type = field(156, 157)
    const headerSize = parseTarHeaderSize(header)
    const start = offset + 512

    if (type === 'x' || type === 'g' || type === 'L') {
      if (!Number.isSafeInteger(headerSize) || headerSize > MAX_TAR_PAX_BYTES || start + headerSize > tar.length) {
        throw new ArchiveError('invalid-archive', '无效 tar 扩展头长度')
      }
      const payload = tar.subarray(start, start + headerSize)
      const nextOffset = start + Math.ceil(headerSize / 512) * 512
      if (type === 'x') {
        if (pendingHeaderStart === null) pendingHeaderStart = offset
        nextPax = Object.assign(nextPax ?? Object.create(null), parsePaxRecords(payload))
      } else if (type === 'g') {
        globalPax = Object.assign(globalPax ?? Object.create(null), parsePaxRecords(payload))
        chunks.push(tar.subarray(offset, nextOffset))
      } else {
        if (pendingHeaderStart === null) pendingHeaderStart = offset
        nextLongName = payload.toString('utf8').replace(/\0+$/, '')
      }
      offset = nextOffset
      continue
    }

    const pax = nextPax || globalPax ? { ...(globalPax ?? {}), ...(nextPax ?? {}) } : null
    const longName = nextLongName
    const blockStart = pendingHeaderStart ?? offset
    nextPax = null
    nextLongName = null
    pendingHeaderStart = null

    let size = headerSize
    if (pax?.size !== undefined) {
      if (!/^\d+$/.test(pax.size)) throw new ArchiveError('invalid-archive', '无效 tar 长度')
      size = Number(pax.size)
    }
    if (!Number.isSafeInteger(size) || start + size > tar.length) {
      throw new ArchiveError('invalid-archive', 'tar 条目长度越界')
    }

    const blockEnd = start + Math.ceil(size / 512) * 512
    const entryPath = (pax?.path ?? longName ?? ustarPath).replace(/^\.\//u, '')
    if (!replaceMap.has(entryPath)) {
      chunks.push(tar.subarray(blockStart, blockEnd))
    }
    offset = blockEnd
  }

  for (const [filePath, body] of replaceMap) {
    chunks.push(buildUstarHeader(filePath, body.byteLength))
    if (body.byteLength > 0) {
      chunks.push(body)
      const pad = (512 - (body.byteLength % 512)) % 512
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}
