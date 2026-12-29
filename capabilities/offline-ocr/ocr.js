import { Worker } from 'node:worker_threads'

async function runWorker(workerData, { signal, timeout = 90_000 } = {}) {
  signal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout)
  signal.throwIfAborted()
  const worker = new Worker(new URL('./worker.js', import.meta.url), { execArgv: [], workerData })
  try {
    return await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      worker.once('message', ({ value, error }) => {
        signal.removeEventListener('abort', abort)
        if (error !== undefined) reject(new Error(error))
        else resolve(value)
      })
      worker.once('error', error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      })
      worker.once('exit', code => {
        signal.removeEventListener('abort', abort)
        reject(new Error(`OCR 进程提前退出（${code}）。`))
      })
    })
  } finally {
    await worker.terminate()
  }
}

export async function recognizeImage(path, options = {}) {
  return runWorker({ path }, options)
}

export async function recognizeImages(paths, { signal, timeout } = {}) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('请至少提供一张待识别的 PNG 或 JPEG 图片。')
  }
  const effectiveTimeout = timeout ?? Math.min(600_000, Math.max(90_000, paths.length * 45_000))
  return runWorker({ paths }, { signal, timeout: effectiveTimeout })
}
