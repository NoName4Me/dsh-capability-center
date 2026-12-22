import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { MAX_UPLOAD_BYTES } from '../../packages/publisher/index.js'
import { prepareExternalCapability } from './import.js'

const SESSION_TTL_MS = 30 * 60 * 1000

const HTML_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>DSH 能力中心 · 外部能力导入工作台</title>
<style>
  :root {
    --bg: #f8fafc;
    --card: #ffffff;
    --text: #0f172a;
    --muted: #64748b;
    --border: #e2e8f0;
    --border-strong: #cbd5e1;
    --primary: #0f172a;
    --primary-hover: #1e293b;
    --accent-bg: #f1f5f9;
    --ok-bg: #ecfdf5;
    --ok-text: #065f46;
    --ok-border: #a7f3d0;
    --warn-bg: #fffbeb;
    --warn-text: #92400e;
    --warn-border: #fde68a;
    --err-bg: #fef2f2;
    --err-text: #991b1b;
    --err-border: #fecaca;
    --radius: 12px;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  .wrap { max-width: 960px; margin: 0 auto; padding: 28px 20px 64px; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 24px; }
  header h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
  header p { margin: 4px 0 0; font-size: 13px; color: var(--muted); }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 500; border: 1px solid var(--border); background: var(--card); color: var(--muted); }
  .pill.ok { background: var(--ok-bg); color: var(--ok-text); border-color: var(--ok-border); }
  .pill.warn { background: var(--warn-bg); color: var(--warn-text); border-color: var(--warn-border); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 22px; margin-bottom: 18px; box-shadow: 0 1px 2px rgba(15,23,42,0.03); }
  .card-title { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 0 0 14px; font-size: 15px; font-weight: 600; }
  .tabs { display: inline-flex; background: var(--accent-bg); padding: 3px; border-radius: 9px; margin-bottom: 16px; }
  .tab { border: 0; background: transparent; padding: 7px 14px; border-radius: 7px; font-size: 13px; font-weight: 500; color: var(--muted); cursor: pointer; }
  .tab.active { background: var(--card); color: var(--text); box-shadow: 0 1px 2px rgba(15,23,42,0.08); }
  .dropzone {
    border: 1.5px dashed var(--border-strong);
    border-radius: 10px;
    background: var(--bg);
    padding: 34px 20px;
    text-align: center;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  .dropzone:hover, .dropzone.drag { border-color: var(--primary); background: var(--accent-bg); }
  .dropzone strong { display: block; font-size: 14px; margin-bottom: 4px; }
  .dropzone span { font-size: 12px; color: var(--muted); }
  .row { display: flex; gap: 10px; align-items: center; }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  @media (max-width: 680px) { .grid { grid-template-columns: 1fr; } }
  .field { display: flex; flex-direction: column; gap: 5px; }
  .field.full { grid-column: 1 / -1; }
  label { font-size: 12px; font-weight: 600; color: var(--text); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  label .hint { font-weight: 400; color: var(--muted); }
  input[type="text"], textarea, select {
    width: 100%;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    padding: 9px 11px;
    font-size: 13px;
    color: var(--text);
    background: var(--card);
    font-family: inherit;
  }
  input[readonly] { background: var(--accent-bg); color: var(--muted); cursor: not-allowed; }
  textarea { min-height: 68px; resize: vertical; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    border: 1px solid transparent; border-radius: 8px; padding: 9px 16px;
    font-size: 13px; font-weight: 600; cursor: pointer; transition: opacity 0.15s;
  }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .btn-primary { background: var(--primary); color: #fff; }
  .btn-primary:hover:not(:disabled) { background: var(--primary-hover); }
  .btn-ghost { background: var(--card); color: var(--text); border-color: var(--border-strong); }
  .btn-ghost:hover:not(:disabled) { background: var(--accent-bg); }
  .alert { padding: 11px 14px; border-radius: 9px; font-size: 13px; margin-top: 12px; border: 1px solid; }
  .alert.err { background: var(--err-bg); color: var(--err-text); border-color: var(--err-border); white-space: pre-wrap; }
  .alert.ok { background: var(--ok-bg); color: var(--ok-text); border-color: var(--ok-border); }
  .alert.warn { background: var(--warn-bg); color: var(--warn-text); border-color: var(--warn-border); }
  .check-box {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px 16px;
    margin-top: 16px;
  }
  .check-box h3 { margin: 0 0 10px; font-size: 13px; font-weight: 600; }
  .kv { display: grid; grid-template-columns: 120px minmax(0, 1fr); gap: 6px 12px; font-size: 12.5px; }
  .kv dt { color: var(--muted); }
  .kv dd { margin: 0; word-break: break-all; }
  .fixes { margin: 10px 0 0; padding-left: 18px; font-size: 12.5px; color: var(--warn-text); }
  .hidden { display: none !important; }
  .unlock-label { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 500; color: var(--muted); cursor: pointer; }
  .actions { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-top: 18px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>DSH 能力中心 · 外部能力导入工作台</h1>
      <p>在外网环境将外部技能包或插件一键转换为标准离线 <code class="mono">.upload.zip</code>，拷入内网管理端即可上传发布。</p>
    </div>
    <span class="pill">仅本机 127.0.0.1 可访问</span>
  </header>

  <section class="card" id="source-card">
    <div class="card-title">
      <span>1. 选择外部能力来源</span>
      <span class="pill" id="source-status">等待输入</span>
    </div>

    <div class="tabs">
      <button class="tab active" data-tab="file" type="button">拖拽 / 上传压缩包</button>
      <button class="tab" data-tab="remote" type="button">npm 包名 / URL / 本地路径</button>
    </div>

    <div id="pane-file">
      <label class="dropzone" id="dropzone">
        <input id="file-input" type="file" accept=".zip,.tgz,.gz" class="hidden" />
        <strong>点击选择或将外部技能 / 插件压缩包（.zip / .tgz / .tar.gz）拖入此处</strong>
        <span>自动识别技能、插件及自带技能的插件；单文件上限 128 MiB</span>
      </label>
    </div>

    <div id="pane-remote" class="hidden">
      <div class="row">
        <input id="remote-input" type="text" class="mono" placeholder="例如 @scope/dsh-plugin@1.0.0、https://github.com/org/repo/tree/main/skills/foo 或本地路径" />
        <button id="inspect-remote-btn" class="btn btn-primary" type="button">解析预览</button>
      </div>
      <p style="margin:8px 0 0;font-size:12px;color:var(--muted);">
        支持：npm 包名（自动拉取并补齐离线依赖）、GitHub 仓库/子目录链接、直链 .zip/.tgz URL、本机目录或压缩包路径。
      </p>
    </div>

    <div id="source-error" class="alert err hidden"></div>
  </section>

  <section class="card hidden" id="check-card">
    <div class="card-title">
      <span>2. 即将生效的能力清单 Check</span>
      <div class="row">
        <span class="pill ok" id="badge-kind"></span>
        <span class="pill" id="badge-source"></span>
      </div>
    </div>

    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;gap:10px;flex-wrap:wrap;">
      <span style="font-size:12.5px;color:var(--muted);">默认严格保持与上游原包一致的 <strong>能力 ID</strong> 与 <strong>版本号</strong>，便于后续平滑升级。</span>
      <label class="unlock-label">
        <input type="checkbox" id="unlock-identity" />
        <span>解锁自定义 ID / 版本</span>
      </label>
    </div>

    <div class="grid">
      <div class="field">
        <label for="f-id">能力 ID <span class="hint" id="hint-id">与上游保持一致</span></label>
        <input id="f-id" type="text" class="mono" readonly />
      </div>
      <div class="field">
        <label for="f-version">版本号 <span class="hint" id="hint-version">与上游保持一致</span></label>
        <input id="f-version" type="text" class="mono" readonly />
      </div>
      <div class="field hidden" id="wrap-pkg">
        <label for="f-pkg">npm 包名 <span class="hint">插件强制与原包一致</span></label>
        <input id="f-pkg" type="text" class="mono" readonly />
      </div>
      <div class="field hidden" id="wrap-category">
        <label for="f-category">插件分类</label>
        <select id="f-category">
          <option value="">常规插件</option>
          <option value="mcp">MCP 工具插件 (mcp)</option>
        </select>
      </div>
      <div class="field">
        <label for="f-name">显示名称</label>
        <input id="f-name" type="text" />
      </div>
      <div class="field">
        <label for="f-dsh">兼容 DSH 版本范围</label>
        <input id="f-dsh" type="text" class="mono" />
      </div>
      <div class="field full">
        <label for="f-desc">一句话简介</label>
        <textarea id="f-desc"></textarea>
      </div>
      <div class="field full">
        <label for="f-changelog">更新说明 <span class="hint">可选</span></label>
        <input id="f-changelog" type="text" placeholder="例如：首次从外部引入 / 同步上游 v1.2.0" />
      </div>
    </div>

    <div class="check-box">
      <h3>生效声明核对（即将写入 capability.json）</h3>
      <dl class="kv" id="manifest-preview"></dl>
      <ul class="fixes hidden" id="autofix-list"></ul>
    </div>

    <div id="build-error" class="alert err hidden"></div>
    <div id="build-success" class="alert ok hidden"></div>

    <div class="actions">
      <button id="reset-btn" class="btn btn-ghost" type="button">重新选择来源</button>
      <button id="build-btn" class="btn btn-primary" type="button">生成并下载 .upload.zip</button>
    </div>
  </section>
</div>

<script>
(() => {
  let current = null;
  const $ = id => document.getElementById(id);

  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const mode = btn.dataset.tab;
      $('pane-file').classList.toggle('hidden', mode !== 'file');
      $('pane-remote').classList.toggle('hidden', mode !== 'remote');
    });
  });

  function setError(elId, msg) {
    const el = $(elId);
    if (!msg) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function updatePreview() {
    if (!current) return;
    const id = $('f-id').value.trim();
    const version = $('f-version').value.trim();
    const name = $('f-name').value.trim();
    const dsh = $('f-dsh').value.trim();
    const cat = $('f-category').value;
    const isPlugin = current.defaults.kind === 'plugin';
    const rows = [
      ['输出文件名', id && version ? id + '-' + version + '.upload.zip' : '(待补全)'],
      ['能力标识', (id || '(空)') + '@' + (version || '(空)')],
      ['类型 / 检验', isPlugin ? 'plugin · plugin-bundle' : 'skill · skill-discovery (' + (id || '-') + ')'],
      ['显示名称', name || '(空)'],
      ['兼容 DSH', dsh || '(空)'],
    ];
    if (isPlugin) {
      rows.push(['npm 包名', current.defaults.packageName || '-']);
      rows.push(['分类', cat === 'mcp' ? 'MCP 工具插件 (mcp)' : '常规插件']);
      if (current.defaults.hasBundledSkill) {
        rows.push(['内置技能', '检测到 SKILL.md（随插件一并打包）']);
      }
      if (current.defaults.dependencies?.length) {
        rows.push(['内联依赖', current.defaults.dependencies.join(', ')]);
      }
    } else if (current.defaults.fileCount != null) {
      rows.push(['包含文件数', current.defaults.fileCount + ' 个文件']);
    }
    const dl = $('manifest-preview');
    dl.innerHTML = rows.map(([k, v]) => '<dt>' + escapeHtml(k) + '</dt><dd class="mono">' + escapeHtml(v) + '</dd>').join('');
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function applyIdentityLock() {
    if (!current) return;
    const unlocked = $('unlock-identity').checked;
    const isTarballPlugin = current.defaults.kind === 'plugin' && current.isTarball;
    const needIdFix = !current.defaults.idValid;
    const needVersionFix = !current.defaults.hasUpstreamVersion && !isTarballPlugin;

    $('f-id').readOnly = !(unlocked || needIdFix);
    $('hint-id').textContent = needIdFix ? '上游名称不合规，请手动指定' : (unlocked ? '自定义模式' : '与上游保持一致');

    $('f-version').readOnly = isTarballPlugin || !(unlocked || needVersionFix);
    $('hint-version').textContent = isTarballPlugin
      ? '与插件 .tgz 一致（不可改）'
      : (needVersionFix ? '上游未声明版本，可确认修改' : (unlocked ? '自定义模式' : '与上游保持一致'));

    $('f-dsh').readOnly = isTarballPlugin;
  }

  function renderInspected(data) {
    current = data;
    setError('source-error', '');
    setError('build-error', '');
    $('build-success').classList.add('hidden');

    const d = data.defaults;
    const isPlugin = d.kind === 'plugin';
    $('badge-kind').textContent = isPlugin ? '插件 (plugin)' : '技能 (skill)';
    $('badge-source').textContent = '来源：' + data.sourceKind;
    $('source-status').textContent = '解析完成';
    $('source-status').className = 'pill ok';

    $('unlock-identity').checked = false;
    $('f-id').value = d.idValid ? d.id : '';
    $('f-version').value = d.version || '0.1.0';
    $('f-name').value = d.name || d.id || '';
    $('f-dsh').value = d.dshRange || '>=0.2.1-rc.2 <1.0.0';
    $('f-desc').value = d.description || '';
    $('f-changelog').value = d.changelog || '';
    $('f-pkg').value = d.packageName || '';
    $('f-category').value = d.category === 'mcp' ? 'mcp' : '';

    $('wrap-pkg').classList.toggle('hidden', !isPlugin);
    $('wrap-category').classList.toggle('hidden', !isPlugin);

    const fixList = $('autofix-list');
    if (d.autoFixes && d.autoFixes.length) {
      fixList.innerHTML = d.autoFixes.map(f => '<li>' + escapeHtml(f) + '</li>').join('');
      fixList.classList.remove('hidden');
    } else {
      fixList.classList.add('hidden');
    }

    applyIdentityLock();
    updatePreview();
    $('check-card').classList.remove('hidden');
  }

  async function inspectFile(file) {
    setError('source-error', '');
    $('source-status').textContent = '正在解析上传文件…';
    $('source-status').className = 'pill warn';
    try {
      const res = await fetch('/api/inspect-file', {
        method: 'POST',
        headers: { 'x-file-name': encodeURIComponent(file.name) },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '解析失败');
      renderInspected(data);
    } catch (err) {
      $('source-status').textContent = '解析失败';
      $('source-status').className = 'pill';
      setError('source-error', err.message || String(err));
    }
  }

  async function inspectRemote() {
    const source = $('remote-input').value.trim();
    if (!source) return setError('source-error', '请输入 npm 包名、URL、GitHub 链接或本地路径');
    setError('source-error', '');
    $('inspect-remote-btn').disabled = true;
    $('source-status').textContent = '正在拉取并解析（含离线依赖检查）…';
    $('source-status').className = 'pill warn';
    try {
      const res = await fetch('/api/inspect-source', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '解析失败');
      renderInspected(data);
    } catch (err) {
      $('source-status').textContent = '解析失败';
      $('source-status').className = 'pill';
      setError('source-error', err.message || String(err));
    } finally {
      $('inspect-remote-btn').disabled = false;
    }
  }

  async function buildAndDownload() {
    if (!current) return;
    setError('build-error', '');
    $('build-success').classList.add('hidden');
    $('build-btn').disabled = true;
    $('build-btn').textContent = '正在校验并打包…';
    try {
      const payload = {
        sessionId: current.sessionId,
        id: $('f-id').value.trim(),
        version: $('f-version').value.trim(),
        name: $('f-name').value.trim(),
        description: $('f-desc').value.trim(),
        dshRange: $('f-dsh').value.trim(),
        category: current.defaults.kind === 'plugin' ? $('f-category').value : '',
        changelog: $('f-changelog').value.trim(),
      };
      const res = await fetch('/api/build', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || '打包失败');
      }
      const blob = await res.blob();
      const id = res.headers.get('x-capability-id') || payload.id;
      const version = res.headers.get('x-capability-version') || payload.version;
      const digest = res.headers.get('x-capability-sha256') || '';
      const filename = id + '-' + version + '.upload.zip';

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      const okEl = $('build-success');
      okEl.innerHTML = '<strong>已生成并开始下载：</strong><code class="mono">' + escapeHtml(filename) + '</code>（' + blob.size + ' B）'
        + (digest ? '<br/><span style="font-size:12px;">SHA-256: <code class="mono">' + escapeHtml(digest) + '</code></span>' : '')
        + '<br/><span style="font-size:12px;">下一步：将此文件拷入内网，打开能力中心管理端 →「上传版本」直接拖入即可发布。</span>';
      okEl.classList.remove('hidden');
    } catch (err) {
      setError('build-error', err.message || String(err));
    } finally {
      $('build-btn').disabled = false;
      $('build-btn').textContent = '生成并下载 .upload.zip';
    }
  }

  const dropzone = $('dropzone');
  const fileInput = $('file-input');
  dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('drag'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
  dropzone.addEventListener('drop', e => {
    e.preventDefault();
    dropzone.classList.remove('drag');
    const file = e.dataTransfer?.files?.[0];
    if (file) inspectFile(file);
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) inspectFile(file);
  });

  $('inspect-remote-btn').addEventListener('click', inspectRemote);
  $('remote-input').addEventListener('keydown', e => { if (e.key === 'Enter') inspectRemote(); });
  $('unlock-identity').addEventListener('change', applyIdentityLock);
  ['f-id', 'f-version', 'f-name', 'f-dsh', 'f-desc', 'f-category', 'f-changelog'].forEach(id => {
    $(id).addEventListener('input', updatePreview);
    $(id).addEventListener('change', updatePreview);
  });
  $('build-btn').addEventListener('click', buildAndDownload);
  $('reset-btn').addEventListener('click', async () => {
    if (current?.sessionId) {
      fetch('/api/session/' + encodeURIComponent(current.sessionId), { method: 'DELETE' }).catch(() => {});
    }
    current = null;
    $('check-card').classList.add('hidden');
    $('source-status').textContent = '等待输入';
    $('source-status').className = 'pill';
    setError('source-error', '');
  });
})();
</script>
</body>
</html>
`

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readRequestBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) {
      throw new Error(`上传文件超过上限（${Math.round(maxBytes / 1024 / 1024)} MiB）`)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function createImportUiServer(options = {}) {
  const port = Number(options.port ?? 4319)
  const host = options.host ?? '127.0.0.1'
  const sessions = new Map()

  async function removeSession(sessionId) {
    const entry = sessions.get(sessionId)
    if (!entry) return
    sessions.delete(sessionId)
    clearTimeout(entry.timer)
    await entry.cleanup().catch(() => {})
  }

  function registerSession(prepared, extraCleanup = async () => {}) {
    const sessionId = randomUUID()
    const cleanup = async () => {
      await prepared.cleanup().catch(() => {})
      await extraCleanup().catch(() => {})
    }
    const timer = setTimeout(() => { void removeSession(sessionId) }, SESSION_TTL_MS)
    timer.unref?.()
    sessions.set(sessionId, { prepared, cleanup, timer })
    return sessionId
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}`)
      if (req.method === 'GET' && url.pathname === '/') {
        const html = Buffer.from(HTML_PAGE, 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': html.length,
          'cache-control': 'no-store',
        })
        res.end(html)
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/inspect-file') {
        const rawName = decodeURIComponent(String(req.headers['x-file-name'] ?? 'upload.zip'))
        const safeName = basename(rawName).replace(/[^A-Za-z0-9._-]/g, '_') || 'upload.zip'
        const body = await readRequestBody(req, MAX_UPLOAD_BYTES)
        if (!body.length) return sendJson(res, 400, { error: '上传文件为空' })
        const uploadDir = await mkdtemp(join(tmpdir(), 'dsh-cc-ui-'))
        const filePath = join(uploadDir, safeName)
        await writeFile(filePath, body)
        const cleanupUploadDir = () => rm(uploadDir, { recursive: true, force: true })
        try {
          const prepared = await prepareExternalCapability(filePath)
          const sessionId = registerSession(prepared, cleanupUploadDir)
          return sendJson(res, 200, {
            sessionId,
            sourceKind: 'upload',
            alreadyUploadZip: prepared.alreadyUploadZip,
            isTarball: prepared.isTarball,
            defaults: prepared.defaults,
          })
        } catch (error) {
          await cleanupUploadDir().catch(() => {})
          throw error
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/inspect-source') {
        const body = await readRequestBody(req, 64 * 1024)
        const parsed = JSON.parse(body.toString('utf8'))
        const source = String(parsed?.source ?? '').trim()
        if (!source) return sendJson(res, 400, { error: '请提供 npm 包名、URL 或本地路径' })
        const prepared = await prepareExternalCapability(source)
        const sessionId = registerSession(prepared)
        return sendJson(res, 200, {
          sessionId,
          sourceKind: prepared.sourceKind,
          alreadyUploadZip: prepared.alreadyUploadZip,
          isTarball: prepared.isTarball,
          defaults: prepared.defaults,
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/build') {
        const body = await readRequestBody(req, 64 * 1024)
        const payload = JSON.parse(body.toString('utf8'))
        const session = sessions.get(payload?.sessionId)
        if (!session) return sendJson(res, 404, { error: '解析会话已过期，请重新选择来源' })
        const result = await session.prepared.finalize({
          id: payload.id || undefined,
          name: payload.name || undefined,
          version: payload.version || undefined,
          description: payload.description || undefined,
          dshRange: payload.dshRange || undefined,
          category: payload.category === 'mcp' ? 'mcp' : undefined,
          changelog: payload.changelog || undefined,
          inMemory: true,
        })
        const filename = `${result.id}-${result.version}.upload.zip`
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': result.upload.length,
          'content-disposition': `attachment; filename="${filename}"`,
          'x-capability-id': result.id,
          'x-capability-version': result.version,
          'x-capability-kind': result.kind,
          'x-capability-sha256': result.sha256,
          'cache-control': 'no-store',
        })
        res.end(result.upload)
        return
      }

      if (req.method === 'DELETE' && url.pathname.startsWith('/api/session/')) {
        const sessionId = decodeURIComponent(url.pathname.slice('/api/session/'.length))
        await removeSession(sessionId)
        return sendJson(res, 200, { ok: true })
      }

      sendJson(res, 404, { error: 'Not Found' })
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, resolveListen)
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const url = `http://${host}:${actualPort}`

  const close = async () => {
    for (const sessionId of [...sessions.keys()]) {
      await removeSession(sessionId)
    }
    await new Promise(resolveClose => server.close(resolveClose))
  }

  return { server, url, port: actualPort, close }
}

function tryOpenBrowser(url) {
  if (process.platform === 'darwin') {
    execFile('open', [url], () => {})
  } else if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], () => {})
  } else {
    execFile('xdg-open', [url], () => {})
  }
}

export async function startImportUi(options = {}) {
  const { url, close } = await createImportUiServer(options)
  console.log(`\n◆ DSH 外部能力导入工作台已启动：${url}`)
  console.log('  支持拖拽外部技能 / 插件压缩包（.zip / .tgz / .tar.gz），或输入 npm 包名 / URL / GitHub 链接。')
  console.log('  按 Ctrl+C 退出。\n')
  if (!options.noOpen) tryOpenBrowser(url)
  const shutdown = () => {
    void close().finally(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
