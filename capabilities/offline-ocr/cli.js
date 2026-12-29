import { readdir, stat } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { recognizeImage, recognizeImages } from './ocr.js'

const supportedExts = new Set(['.png', '.jpg', '.jpeg'])

async function listImagesInDir(dirPath) {
  const entries = await readdir(dirPath, { withFileTypes: true })
  const files = entries
    .filter(entry => entry.isFile() && !entry.name.startsWith('.') && supportedExts.has(extname(entry.name).toLowerCase()))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map(name => join(dirPath, name))
  if (files.length === 0) {
    throw new Error('目录中未找到可识别的 PNG 或 JPEG 图片。')
  }
  return files
}

try {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    throw new Error('用法：node cli.js <图片路径或图片目录> [更多图片路径...] [json|text]')
  }
  let format = 'json'
  if (args.length >= 2 && (args[args.length - 1] === 'json' || args[args.length - 1] === 'text')) {
    format = args.pop()
  }
  if (args.length === 0) {
    throw new Error('用法：node cli.js <图片路径或图片目录> [更多图片路径...] [json|text]')
  }

  let result
  if (args.length === 1) {
    const target = resolve(args[0])
    const info = await stat(target)
    if (info.isDirectory()) {
      const files = await listImagesInDir(target)
      result = await recognizeImages(files)
    } else {
      result = await recognizeImage(target)
    }
  } else {
    const files = args.map(item => resolve(item))
    result = await recognizeImages(files)
  }

  process.stdout.write(format === 'text' ? result.text : JSON.stringify(result) + '\n')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
