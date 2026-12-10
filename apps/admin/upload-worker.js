import { parentPort, workerData } from 'node:worker_threads'
import { readCapabilityUpload } from '../../packages/publisher/index.js'

try {
  const bytes = Buffer.isBuffer(workerData) ? workerData : Buffer.from(workerData)
  const parsed = readCapabilityUpload(bytes)
  parentPort.postMessage({ ok: true, parsed })
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  })
}
