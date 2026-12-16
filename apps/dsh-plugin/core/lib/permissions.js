const TYPE_LABELS = {
  skill: '技能',
  plugin: '插件',
  python: 'Python 库',
  composite: '能力包',
}

function collectDirectBadges(item) {
  const badges = []
  const seen = new Set()
  const add = (id, label, tone, reason) => {
    if (seen.has(id)) return
    seen.add(id)
    badges.push({ id, label, tone, reason })
  }

  if (item.type === 'skill') {
    add('local-skill-fs', '读写技能目录', 'low', '仅在 ~/.dsh/skills 下写入受管技能文档与脚本资源')
  }
  if (item.type === 'python' || item.runtime?.python !== undefined || item.compatibility?.python !== undefined) {
    add('python-runtime', 'Python 运行环境', 'medium', '使用独立隔离的 Python 依赖路径或虚拟环境执行脚本')
  }
  if (item.category === 'mcp') {
    add('mcp-bridge', 'MCP 外部服务', 'medium', '通过 MCP 协议连接外部工具或内网服务接口')
  }
  if (item.type === 'plugin') {
    add('host-plugin', 'DSH 宿主插件', 'elevated', '运行在 DSH 宿主进程内，可注册工具、路由或界面扩展')
  }
  const checks = Array.isArray(item.checks) ? item.checks : []
  if (checks.some(check => ['tool', 'exec', 'command', 'python-import'].includes(check?.type))) {
    add('local-exec', '本地工具/脚本校验', 'medium', '安装或自检时会调用本地受限校验命令或工具')
  }
  if (item.artifact?.sha256) {
    add('sha256-verified', 'SHA-256 完整性校验', 'safe', '离线下载后强制核验制品哈希与签名索引')
  }
  return badges
}

export function summarizeCapabilityPermissions(item, catalogById = new Map()) {
  const badges = collectDirectBadges(item)
  const seen = new Set(badges.map(badge => badge.id))
  const dependencies = Array.isArray(item.dependencies) ? item.dependencies : []

  if (dependencies.length > 0) {
    if (!seen.has('dependencies')) {
      seen.add('dependencies')
      badges.push({
        id: 'dependencies',
        label: `联动 ${dependencies.length} 项依赖`,
        tone: 'low',
        reason: `将按版本锁定自动检查或安装：${dependencies.map(dep => `${dep.id}@${dep.version}`).join('、')}`,
      })
    }
    for (const dep of dependencies) {
      const child = catalogById.get(dep.id)
      if (!child) continue
      for (const childBadge of collectDirectBadges(child)) {
        if (childBadge.id === 'sha256-verified' || seen.has(childBadge.id)) continue
        seen.add(childBadge.id)
        badges.push({
          ...childBadge,
          reason: `${childBadge.reason}（来自依赖 ${child.name ?? dep.id}）`,
        })
      }
    }
  }

  const level = badges.some(badge => badge.tone === 'elevated')
    ? 'elevated'
    : badges.some(badge => badge.tone === 'medium')
      ? 'medium'
      : 'low'

  const typeLabel = item.category === 'mcp' ? 'MCP' : (TYPE_LABELS[item.type] ?? item.type)
  const summary = level === 'elevated'
    ? `${typeLabel}会在 DSH 宿主进程内加载扩展代码，请确认来源可信。`
    : level === 'medium'
      ? `${typeLabel}需要调用本地运行环境或外部接口，均在受管目录内执行。`
      : `${typeLabel}仅使用受管本地目录，不修改 DSH 宿主核心代码。`

  return {
    level,
    summary,
    badges,
  }
}
