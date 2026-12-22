import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { ID, OFFICIAL_PREFIX, VERSION } from '../../packages/protocol/index.js'

const c = {
  bold: s => `\x1b[1m${s}\x1b[0m`,
  dim: s => `\x1b[2m${s}\x1b[0m`,
  cyan: s => `\x1b[36m${s}\x1b[0m`,
  green: s => `\x1b[32m${s}\x1b[0m`,
  yellow: s => `\x1b[33m${s}\x1b[0m`,
  red: s => `\x1b[31m${s}\x1b[0m`,
}

export async function askText(rl, { label, defaultValue = '', validate, required = false, hint = '' }) {
  while (true) {
    const defaultHint = defaultValue ? ` ${c.dim(`(${defaultValue})`)}` : ''
    const extraHint = hint ? ` ${c.dim(hint)}` : ''
    const answer = (await rl.question(`${c.cyan('?')} ${c.bold(label)}${extraHint}${defaultHint}: `)).trim()
    const value = answer || defaultValue
    if (required && !value) {
      console.error(`  ${c.red('✖')} 该项不能为空，请重新输入。`)
      continue
    }
    if (validate) {
      const error = validate(value)
      if (error) {
        console.error(`  ${c.red('✖')} ${error}`)
        continue
      }
    }
    return value
  }
}

export async function askSelect(rl, { label, options, defaultIndex = 0 }) {
  console.log(`${c.cyan('?')} ${c.bold(label)}`)
  options.forEach((opt, idx) => {
    const marker = idx === defaultIndex ? c.green('›') : ' '
    console.log(`  ${marker} ${c.bold(String(idx + 1))}. ${opt.label}${opt.hint ? ` ${c.dim(`- ${opt.hint}`)}` : ''}`)
  })
  while (true) {
    const answer = (await rl.question(`  请选择序号 ${c.dim(`(默认 ${defaultIndex + 1})`)}: `)).trim()
    if (!answer) return options[defaultIndex].value
    const byNum = Number(answer)
    if (Number.isInteger(byNum) && byNum >= 1 && byNum <= options.length) {
      return options[byNum - 1].value
    }
    const byVal = options.find(opt => opt.value.toLowerCase() === answer.toLowerCase())
    if (byVal) return byVal.value
    console.error(`  ${c.red('✖')} 请输入 1-${options.length} 之间的序号。`)
  }
}

export async function askConfirm(rl, { label, defaultValue = true }) {
  const hint = defaultValue ? 'Y/n' : 'y/N'
  while (true) {
    const answer = (await rl.question(`${c.cyan('?')} ${c.bold(label)} ${c.dim(`(${hint})`)}: `)).trim().toLowerCase()
    if (!answer) return defaultValue
    if (['y', 'yes', '是'].includes(answer)) return true
    if (['n', 'no', '否'].includes(answer)) return false
    console.error(`  ${c.red('✖')} 请输入 y 或 n。`)
  }
}

function printManifestCheck(log, { defaults, opts }) {
  log('')
  log(c.bold('┌─ 即将生效的能力清单 Check ─────────────────────────'))
  log(`│ 能力类型：${c.bold(defaults.kind === 'plugin' ? '插件 (plugin)' : '技能 (skill)')}`)
  log(`│ 能力 ID ：${c.bold(opts.id)} ${opts.id === defaults.id ? c.dim('(与上游保持一致)') : c.yellow('(已自定义)')}`)
  log(`│ 显示名称：${opts.name}`)
  log(`│ 版本号  ：${c.bold(opts.version)} ${defaults.hasUpstreamVersion && opts.version === defaults.version ? c.dim('(与上游保持一致)') : ''}`)
  if (defaults.packageName) log(`│ npm 包名：${defaults.packageName}`)
  if (defaults.kind === 'plugin') {
    log(`│ 能力分类：${opts.category === 'mcp' ? 'MCP 工具插件 (mcp)' : '常规插件'}`)
    if (defaults.hasBundledSkill) log(`│ 内置技能：检测到 SKILL.md（随插件一并打包）`)
  }
  log(`│ DSH 兼容：${opts.dshRange || defaults.dshRange}`)
  log(`│ 简介    ：${opts.description}`)
  if (opts.changelog) log(`│ 更新说明：${opts.changelog}`)
  log(`│ 输出文件：${opts.out}`)
  if (defaults.autoFixes?.length) {
    log(`│ ${c.yellow('自动适配')}：`)
    for (const fix of defaults.autoFixes) log(`│   • ${fix}`)
  }
  log(c.bold('└────────────────────────────────────────────────────'))
  log('')
}

export async function runInteractiveImportWizard(initialSource, initialOptions, helpers, streams = {}) {
  const rl = createInterface({
    input: streams.input ?? process.stdin,
    output: streams.output ?? process.stdout,
  })
  const log = streams.log ?? console.log

  try {
    log('')
    log(c.bold('◆ DSH 能力中心 · 外部能力导入向导'))
    log(c.dim('  支持本地目录 / .zip 技能包 / .tgz 插件包 / npm 包名 / 下载 URL / GitHub 链接'))
    log('')

    const source = initialSource || await askText(rl, {
      label: '能力来源（路径 / npm 包名 / URL）',
      required: true,
    })

    const prepared = await helpers.prepareExternalCapability(source, {
      ...initialOptions,
      onStatus: msg => log(`  ${c.dim('…')} ${msg}`),
    })

    try {
      const defaults = prepared.defaults
      const kindLabel = defaults.kind === 'plugin' ? '插件 (plugin)' : '技能 (skill)'
      log(`  ${c.green('✔')} 已识别为 ${c.bold(kindLabel)}（来源：${prepared.sourceKind}）`)
      if (prepared.alreadyUploadZip) {
        log(`  ${c.green('✔')} 该文件本身已是标准 .upload.zip（${defaults.id}@${defaults.version}），可直接上传管理端。`)
        return prepared.finalize(initialOptions)
      }

      const opts = { ...initialOptions }

      // 默认严格保持与上游一致的 ID 和版本；仅当上游不合规、缺失或用户显式传参时才询问/覆盖
      if (!opts.id) {
        if (defaults.idValid) {
          opts.id = defaults.id
          log(`  ${c.dim('•')} 能力 ID（沿用上游）：${c.bold(opts.id)}`)
        } else {
          opts.id = await askText(rl, {
            label: '能力 ID（上游名称不合规，请指定）',
            defaultValue: '',
            required: true,
            hint: '[小写字母/数字/连字符]',
            validate: val => {
              if (!ID.test(val)) return '仅允许小写字母、数字和连字符，且以字母或数字开头'
              if (val.startsWith(OFFICIAL_PREFIX)) return `不能使用官方保留前缀 ${OFFICIAL_PREFIX}`
              return null
            },
          })
        }
      }

      if (!opts.version) {
        if (defaults.hasUpstreamVersion || (defaults.kind === 'plugin' && prepared.isTarball)) {
          opts.version = defaults.version
          log(`  ${c.dim('•')} 版本号（沿用上游）：${c.bold(opts.version)}`)
        } else {
          opts.version = await askText(rl, {
            label: '版本号（上游未声明，请确认）',
            defaultValue: defaults.version,
            required: true,
            validate: val => (VERSION.test(val) ? null : '需为 SemVer 格式，例如 0.1.0'),
          })
        }
      }

      if (!opts.name) {
        opts.name = await askText(rl, {
          label: '显示名称',
          defaultValue: defaults.name || opts.id,
          required: true,
        })
      }

      if (!opts.description) {
        opts.description = await askText(rl, {
          label: '一句话简介',
          defaultValue: defaults.description,
          required: true,
        })
      }

      if (opts.category === undefined && defaults.kind === 'plugin') {
        const selectedCategory = await askSelect(rl, {
          label: '能力分类',
          defaultIndex: defaults.category === 'mcp' ? 1 : 0,
          options: [
            { value: '', label: '常规插件', hint: '普通 DSH 插件' },
            { value: 'mcp', label: 'MCP 工具插件', hint: '归类到能力中心 MCP 分类下' },
          ],
        })
        if (selectedCategory) opts.category = selectedCategory
      }

      if (!opts.dshRange && !(defaults.kind === 'plugin' && prepared.isTarball)) {
        opts.dshRange = await askText(rl, {
          label: '兼容 DSH 版本范围',
          defaultValue: defaults.dshRange,
          required: true,
        })
      }

      if (opts.changelog === undefined) {
        const changelog = await askText(rl, {
          label: '更新说明（可选，直接回车跳过）',
          defaultValue: defaults.changelog || '',
        })
        if (changelog) opts.changelog = changelog
      }

      if (!opts.out) {
        const defaultOut = `./${opts.id}-${opts.version}.upload.zip`
        opts.out = await askText(rl, {
          label: '输出文件路径',
          defaultValue: defaultOut,
          required: true,
        })
      }

      printManifestCheck(log, { defaults, opts })

      const confirmed = await askConfirm(rl, {
        label: '确认按以上清单生成 .upload.zip？',
        defaultValue: true,
      })
      if (!confirmed) throw new Error('已取消生成')

      const resolvedOut = resolve(opts.out)
      if (!opts.force && existsSync(resolvedOut)) {
        const overwrite = await askConfirm(rl, {
          label: `目标文件 ${opts.out} 已存在，是否覆盖？`,
          defaultValue: true,
        })
        if (!overwrite) throw new Error('已取消导出')
        opts.force = true
      }

      log('')
      const result = await prepared.finalize(opts)
      log(`${c.green('✔')} 已生成标准离线能力包：${c.bold(result.outputPath)}`)
      log(`  ${c.dim(`ID: ${result.id}  版本: ${result.version}  类型: ${result.kind}  大小: ${result.bytes} B`)}`)
      if (result.notes?.length) {
        for (const note of result.notes) log(`  ${c.yellow('!')} ${note}`)
      }
      log(`  ${c.dim('下一步：打开能力中心管理端 →「上传版本」，直接拖入该 .upload.zip 即可校验并发布。')}`)
      log('')
      return result
    } finally {
      await prepared.cleanup()
    }
  } finally {
    rl.close()
  }
}
