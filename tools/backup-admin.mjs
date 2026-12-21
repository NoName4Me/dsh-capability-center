import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Store } from '../apps/admin/store.js'

const args = process.argv.slice(2)
function flag(name) {
  const idx = args.indexOf('--' + name)
  return idx >= 0 ? args[idx + 1] : undefined
}

const defaultData = existsSync(resolve('./data')) && !existsSync(resolve('./.admin-data'))
  ? './data'
  : './.admin-data'
const dataRoot = resolve(flag('data') ?? process.env.CAPABILITY_CENTER_ADMIN_DATA ?? defaultData)
const outRoot = flag('out') ? resolve(flag('out')) : undefined
const store = new Store(dataRoot)
try {
  const result = store.createBackup(outRoot)
  console.log(JSON.stringify(result, null, 2))
} finally {
  store.close()
}
