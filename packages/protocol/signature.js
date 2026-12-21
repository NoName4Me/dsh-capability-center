import { verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  }
  return JSON.stringify(value)
}

export async function trustedPayload(value, publicKeyFile = process.env.CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE) {
  if (!publicKeyFile) return value
  const { signature, ...payload } = value
  if (
    !signature
    || signature.algorithm !== 'ed25519'
    || typeof signature.value !== 'string'
    || !verify(null, Buffer.from(canonical(payload)), await readFile(publicKeyFile), Buffer.from(signature.value, 'base64'))
  ) {
    throw new Error('发布目录签名无效。')
  }
  return payload
}

export function assertTrustedSource(source) {
  const raw = String(process.env.CAPABILITY_CENTER_TRUSTED_SOURCES ?? '').trim()
  if (!raw) return
  const allowed = raw.split(',').map(item => item.trim()).filter(Boolean).map(item => {
    const url = new URL(item)
    url.pathname = url.pathname.replace(/\/*$/, '/')
    return url.href
  })
  if (allowed.length === 0) return
  const actual = new URL(source)
  actual.pathname = actual.pathname.replace(/\/*$/, '/')
  if (!allowed.includes(actual.href)) throw new Error('分发地址不是企业配置的可信发布源。')
}
