#!/usr/bin/env node
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { ID, OFFICIAL_PREFIX, pluginDescriptor } from '../../packages/protocol/index.js'
import { readCapabilityUpload } from '../../packages/publisher/index.js'
import { validateCatalog } from '../../packages/protocol/manifest.js'
import { packDescriptor, zipFiles } from '../../packages/publisher/pack.js'
import { importExternalCapability, prepareExternalCapability } from './import.js'
import { runInteractiveImportWizard } from './prompt.js'
import { startImportUi } from './import-ui.js'

const USAGE = [
  'Usage:',
  '  dsh-cc init <skill|plugin|composite> <id> [targetDir]',
  '  dsh-cc keygen [outDir]',
  '  dsh-cc validate <package.json|capability.json>',
  '  dsh-cc pack <capability.json> <output.zip>',
  '  dsh-cc inspect <upload.zip>',
  '  dsh-cc convert [source: dir|zip|tgz|npm-pkg|url|github] [--id <id>] [--name <title>] [--version <semver>] [--description <desc>] [--category mcp] [--dsh-range <range>] [--changelog <text>] [--out <file.upload.zip>] [--force] [--yes|-y] [--dry-run]',
  '  dsh-cc convert-ui [--port <4319>] [--no-open]',
].join('\n')

function assertValidId(id) {
  if (!ID.test(id ?? '')) throw new Error(`无效能力 ID：${id ?? '(空)'}（仅允许小写字母、数字和连字符，以字母或数字开头）`)
  if (id.startsWith(OFFICIAL_PREFIX)) throw new Error(`能力 ID 不能使用保留前缀 ${OFFICIAL_PREFIX}`)
}

async function writeExclusive(path, content, mode) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, { flag: 'wx', ...(mode !== undefined ? { mode } : {}) })
}

async function initCapability(kind, id, targetArg) {
  if (!['skill', 'plugin', 'composite'].includes(kind)) {
    throw new Error(`不支持的能力类型：${kind ?? '(空)'}（可选 skill | plugin | composite）`)
  }
  assertValidId(id)
  const dir = resolve(targetArg || id)
  const created = []

  if (kind === 'skill') {
    const skillMd = [
      '---',
      `name: ${id}`,
      `description: ${id} 技能能力（离线技能模板）。`,
      '---',
      '',
      `# ${id}`,
      '',
      '在此补充该技能在 DSH 中的使用步骤、约束与输出格式。',
      '',
    ].join('\n')
    const skillZip = zipFiles(new Map([[`${id}/SKILL.md`, Buffer.from(skillMd, 'utf8')]]))
    const descriptor = {
      schemaVersion: 1,
      item: {
        id,
        type: 'skill',
        name: id,
        version: '0.1.0',
        description: `${id} 离线技能能力。`,
        compatibility: { dsh: '>=0.2.1-rc.2 <1.0.0' },
        artifact: { path: `payload/${id}-0.1.0.zip` },
        checks: [{ type: 'skill-discovery', name: id }],
        dependencies: [],
        usage: {
          steps: ['在能力中心安装该技能。', `在 DSH 对话中直接调用 ${id}。`],
          inputs: '按技能说明提供输入文本或文件。',
          output: '返回结构化处理结果。',
          example: `使用 ${id} 完成示例任务。`,
        },
        trial: { prompt: `请介绍 ${id} 技能的使用方法并给出一个示例。` },
        changelog: '初始版本。',
      },
    }
    await writeExclusive(join(dir, id, 'SKILL.md'), skillMd)
    await writeExclusive(join(dir, 'payload', `${id}-0.1.0.zip`), skillZip)
    await writeExclusive(join(dir, 'capability.json'), `${JSON.stringify(descriptor, null, 2)}\n`)
    created.push(`${id}/SKILL.md`, `payload/${id}-0.1.0.zip`, 'capability.json')
  } else if (kind === 'plugin') {
    const pkg = {
      name: id,
      version: '0.1.0',
      type: 'module',
      description: `${id} 原生 DSH 插件能力。`,
      engines: { dsh: '>=0.2.1-rc.2 <1.0.0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      capability: {
        id,
        title: id,
        description: `${id} 原生 DSH 插件能力。`,
        usage: {
          steps: ['在能力中心安装并等待激活。', '在 DSH 对话或界面中使用该插件。'],
          inputs: '按插件说明提供参数。',
          output: '由插件返回执行结果。',
          example: `请帮我试用 ${id} 插件。`,
        },
        trial: { prompt: `请介绍 ${id} 插件的功能并做一次只读演示。` },
        changelog: '初始版本。',
      },
      bundleDependencies: [],
    }
    const patchYml = `plugins:\n  ./plugin.js:\n    enabled: true\n`
    const pluginJs = [
      `export const name = ${JSON.stringify(id)}`,
      '',
      'export function apply(ctx) {',
      `  ctx.logger?.(${JSON.stringify(id)})?.info?.('plugin activated')`,
      '}',
      '',
    ].join('\n')
    await writeExclusive(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
    await writeExclusive(join(dir, 'cordis.patch.yml'), patchYml)
    await writeExclusive(join(dir, 'plugin.js'), pluginJs)
    created.push('package.json', 'cordis.patch.yml', 'plugin.js')
  } else {
    const descriptor = {
      schemaVersion: 1,
      item: {
        id,
        type: 'composite',
        name: id,
        version: '0.1.0',
        description: `${id} 组合能力包（引用已发布的底座能力）。`,
        compatibility: { dsh: '>=0.2.1-rc.2 <1.0.0' },
        checks: [{ type: 'dependencies-ready' }],
        dependencies: [{ id: 'replace-with-published-capability-id', range: '>=0.1.0 <1.0.0' }],
        usage: {
          steps: ['在能力中心一键安装该组合包，将自动按序装配所需依赖。'],
          inputs: '按子能力说明提供输入。',
          output: '组合多个能力协同完成任务。',
          example: `使用 ${id} 组合工作流。`,
        },
        trial: { prompt: `请说明 ${id} 组合包包含哪些能力以及推荐用法。` },
        changelog: '初始版本。',
      },
    }
    await writeExclusive(join(dir, 'capability.json'), `${JSON.stringify(descriptor, null, 2)}\n`)
    created.push('capability.json')
  }

  return { kind, id, dir, created }
}

async function generateSigningKeys(outDirArg) {
  const dir = resolve(outDirArg || '.')
  const privatePath = join(dir, 'catalog-private.pem')
  const publicPath = join(dir, 'catalog-public.pem')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  await writeExclusive(privatePath, privateKey, 0o600)
  await writeExclusive(publicPath, publicKey, 0o644)
  return {
    algorithm: 'ed25519',
    privateKeyPath: privatePath,
    publicKeyPath: publicPath,
    envHints: {
      adminServer: `CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE=${privatePath}`,
      coreBuild: `CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE=${publicPath}`,
    },
  }
}

async function validateFile(targetPath) {
  const raw = JSON.parse(await readFile(resolve(targetPath), 'utf8'))
  if (raw && typeof raw === 'object' && (raw.schemaVersion === 1 && raw.item || ['skill', 'plugin', 'composite'].includes(raw.type))) {
    const item = structuredClone(raw.item ?? raw)
    if (item.artifact && !item.artifact.sha256) {
      item.artifact = { ...item.artifact, sha256: '0'.repeat(64), bytes: item.artifact.bytes || 1 }
    }
    const validated = validateCatalog({ schemaVersion: 2, items: [item] }, 'https://upload.invalid/').items[0]
    return { kind: 'capability-descriptor', valid: true, id: validated.id, type: validated.type, version: validated.version, item: validated }
  }
  const descriptor = pluginDescriptor(raw)
  return { kind: 'plugin-package', valid: true, ...descriptor }
}

function parseImportArgs(argv) {
  const options = {}
  let source = null
  const valueFlags = new Map([
    ['--id', 'id'],
    ['--name', 'name'],
    ['--version', 'version'],
    ['--description', 'description'],
    ['--category', 'category'],
    ['--dsh-range', 'dshRange'],
    ['--changelog', 'changelog'],
    ['--out', 'out'],
    ['-o', 'out'],
  ])
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--force' || token === '-f') {
      options.force = true
    } else if (token === '--dry-run') {
      options.dryRun = true
    } else if (token === '--yes' || token === '-y') {
      options.yes = true
    } else if (valueFlags.has(token)) {
      const next = argv[i + 1]
      if (!next || next.startsWith('-')) throw new Error(`参数 ${token} 缺少值`)
      options[valueFlags.get(token)] = next
      i += 1
    } else if (token.startsWith('--') && token.includes('=')) {
      const idx = token.indexOf('=')
      const flag = token.slice(0, idx)
      const val = token.slice(idx + 1)
      if (!valueFlags.has(flag)) throw new Error(`未知参数：${flag}`)
      options[valueFlags.get(flag)] = val
    } else if (token.startsWith('-')) {
      throw new Error(`未知参数：${token}`)
    } else if (!source) {
      source = token
    } else {
      throw new Error(`多余的位置参数：${token}`)
    }
  }
  return { source, options }
}

const [command, arg1, arg2, arg3] = process.argv.slice(2)
try {
  if (command === 'init') {
    console.log(JSON.stringify(await initCapability(arg1, arg2, arg3), null, 2))
  } else if (command === 'keygen') {
    console.log(JSON.stringify(await generateSigningKeys(arg1), null, 2))
  } else if (command === 'validate') {
    console.log(JSON.stringify(await validateFile(arg1 || 'package.json'), null, 2))
  } else if (command === 'pack' && arg1 && arg2) {
    console.log(JSON.stringify(await packDescriptor(resolve(arg1), resolve(arg2)), null, 2))
  } else if (command === 'inspect' && arg1) {
    const parsed = readCapabilityUpload(await readFile(resolve(arg1)))
    console.log(JSON.stringify({
      ...parsed.item,
      _inspection: {
        artifactBytes: parsed.body?.length ?? 0,
        runtimeAssetCount: parsed.blobs.length,
        runtimeAssets: parsed.blobs.map(blob => ({ path: blob.path, bytes: blob.body.length })),
      },
    }, null, 2))
  } else if (command === 'convert' || command === 'import') {
    const { source, options } = parseImportArgs(process.argv.slice(3))
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !options.yes && !options.dryRun)
    if (interactive) {
      await runInteractiveImportWizard(source, options, { prepareExternalCapability })
    } else {
      const result = await importExternalCapability(source, {
        ...options,
        onStatus: msg => process.stderr.write(`${msg}\n`),
      })
      const { item, ...summary } = result
      console.log(JSON.stringify({
        ...summary,
        ...(options.dryRun ? { item } : {}),
      }, null, 2))
    }
  } else if (command === 'convert-ui' || command === 'import-ui') {
    const argv = process.argv.slice(3)
    const uiOpts = { port: Number(process.env.PORT || 4319), noOpen: false }
    for (let i = 0; i < argv.length; i += 1) {
      if (argv[i] === '--port' || argv[i] === '-p') {
        uiOpts.port = Number(argv[i + 1])
        i += 1
      } else if (argv[i].startsWith('--port=')) {
        uiOpts.port = Number(argv[i].slice('--port='.length))
      } else if (argv[i] === '--no-open') {
        uiOpts.noOpen = true
      } else {
        throw new Error(`未知参数：${argv[i]}`)
      }
    }
    await startImportUi(uiOpts)
  } else {
    throw new Error(USAGE)
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
