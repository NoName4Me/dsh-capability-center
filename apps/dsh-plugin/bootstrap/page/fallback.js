(function () {
  try {
    if (window.parent !== window) {
      const parentDoc = window.parent.document
      const isDark = parentDoc.body?.hasAttribute('data-ds-dark-theme')
        || parentDoc.documentElement.dataset.dsThemeSource === 'dark'
        || parentDoc.documentElement.dataset.theme === 'dark'
      if (isDark) document.documentElement.dataset.theme = 'dark'
      else if (parentDoc.body) document.documentElement.dataset.theme = 'light'
    }
  } catch {
    // Ignore cross-frame checks if restricted.
  }

  const statusEl = document.getElementById('status-text')
  const hintEl = document.getElementById('hint-text')
  const retryBtn = document.getElementById('retry-btn')
  const copyBtn = document.getElementById('copy-btn')
  const restartBtn = document.getElementById('restart-btn')
  let latestDiagnostic = ''

  async function loadStatus() {
    if (statusEl) statusEl.textContent = '正在读取核心运行状态…'
    try {
      const res = await fetch('/dsh-cc/api/core/status', { cache: 'no-store' })
      const data = await res.json().catch(() => ({}))
      latestDiagnostic = JSON.stringify(data, null, 2)
      if (data && data.ready) {
        window.location.reload()
        return
      }
      const lines = []
      if (data?.activeVersion) lines.push('当前活动核心：v' + data.activeVersion)
      if (data?.lastFailure?.version || data?.lastFailure?.message) {
        lines.push('最近故障：' + [data.lastFailure.version, data.lastFailure.message].filter(Boolean).join(' — '))
      }
      if (data?.error) lines.push('状态说明：' + data.error)
      if (lines.length === 0) lines.push('核心尚未就绪（HTTP ' + res.status + '）')
      if (statusEl) statusEl.textContent = lines.join('\n')
    } catch (err) {
      latestDiagnostic = String(err)
      if (statusEl) statusEl.textContent = '无法连接本地引导接口：' + String(err?.message || err)
    }
  }

  retryBtn?.addEventListener('click', () => {
    void loadStatus()
  })

  copyBtn?.addEventListener('click', async () => {
    const text = latestDiagnostic || statusEl?.textContent || ''
    let ok = false
    try {
      if (window.isSecureContext && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        ok = true
      }
    } catch {
      ok = false
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        ok = document.execCommand('copy')
        ta.remove()
      } catch {
        ok = false
      }
    }
    if (hintEl) hintEl.textContent = ok ? '诊断信息已复制到剪贴板。' : '复制失败，请手动选中上方摘要复制。'
  })

  restartBtn?.addEventListener('click', async () => {
    restartBtn.setAttribute('disabled', 'disabled')
    if (hintEl) hintEl.textContent = '正在请求 DSH 重启…'
    try {
      const res = await fetch('/dsh-cc/api/host/restart', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-cc': '1' },
        body: JSON.stringify({ confirm: true }),
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.message || '当前环境不支持自动重启，请手动退出并重新打开 DSH。')
      if (hintEl) hintEl.textContent = '已发送重启请求；若窗口未自动重开，请手动退出并重新打开 DSH。'
    } catch (err) {
      if (hintEl) hintEl.textContent = String(err?.message || err)
      restartBtn.removeAttribute('disabled')
    }
  })

  void loadStatus()
})()
