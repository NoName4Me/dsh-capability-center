import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, readdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { createAdmin } from '../apps/admin/server.js'
import { Store } from '../apps/admin/store.js'
import { CoreService } from '../apps/dsh-plugin/core/service.js'
import { readBoundedUrl } from '../apps/dsh-plugin/bootstrap/lib/http-transport.js'
import { readCapabilityUpload } from '../packages/publisher/index.js'
import {
  createVenv,
  fakeContext,
  root,
  runtimeSkills,
  tempRoot,
} from './helpers.js'

const runFile = promisify(execFile)

async function packTargetIsolated(target, outRoot) {
  await runFile(process.execPath, [join(root, 'tools', 'build.mjs'), '--target', target, '--out-dir', outRoot], {
    cwd: root,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  const dir = join(outRoot, target)
  const uploads = (await readdir(dir)).filter(name => name.endsWith('.upload.zip'))
  assert.equal(uploads.length, 1, `expected one upload zip for ${target}`)
  return join(dir, uploads[0])
}

async function uploadAndPublish(base, token, zipPath) {
  const bytes = await readFile(zipPath)
  const up = await fetch(new URL('api/admin/upload', base), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/zip',
    },
    body: bytes,
  })
  assert.equal(up.status, 201, await up.clone().text())
  const staged = await up.json()
  const pub = await fetch(new URL('api/admin/change', base), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ id: staged.id, version: staged.version, action: 'publish' }),
  })
  assert.equal(pub.status, 200, await pub.clone().text())
  return staged
}

test('ofd-tools and doc-search pack into isolated output, publish, install, pass smoke/template/FTS5 checks, and uninstall cleanly', async () => {
  const temp = await tempRoot('capability-center-ofd-docsearch-')
  const buildOut = join(temp, 'build-out')
  const adminData = join(temp, 'admin-data')
  const home = join(temp, 'dsh-home')
  const token = 'test-admin-token-for-ofd-docsearch-1234'

  const zipPaths = {}
  for (const target of ['ofd-tools', 'doc-search']) {
    zipPaths[target] = await packTargetIsolated(target, buildOut)
    const parsed = readCapabilityUpload(await readFile(zipPaths[target]))
    assert.equal(parsed.item.id, target)
  }

  const store = new Store(adminData)
  const server = createAdmin({ store, token })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/`

  const runtime = await createVenv(join(temp, 'base-py'), { systemSitePackages: true })
  const skills = runtimeSkills()
  const service = new CoreService(fakeContext({ runtime, skills }), {
    version: '1.0.0',
    dataRoot: join(home, 'dsh-cc'),
    http: { readBoundedUrl },
    dshHome: home,
  })

  try {
    await uploadAndPublish(base, token, zipPaths['ofd-tools'])
    await uploadAndPublish(base, token, zipPaths['doc-search'])

    const catRes = await fetch(new URL('catalog.json', base))
    assert.equal(catRes.status, 200)
    const published = await catRes.json()
    const ids = new Set(published.items.map(i => i.id))
    assert.ok(ids.has('ofd-tools'))
    assert.ok(ids.has('doc-search'))

    await service.initialize()

    // 1. Install ofd-tools (pure skill, no extra venv) and run smoke + TemplatePage check
    const ofdOp = await service.waitForOperation(service.startAction(base, 'ofd-tools', 'install').id)
    assert.equal(ofdOp.status, 'ready', ofdOp.error)
    const ofdEntry = service.ledger.get('ofd-tools')
    assert.equal(ofdEntry.version, '1.0.2')
    assert.equal(ofdEntry.auxRuntime, undefined)
    const ofdSmokePath = join(home, 'skills', 'ofd-tools', 'scripts', 'ofd_smoke.py')
    const ofdSmoke = await runFile(runtime.python, [
      '-I', '-B', '-c',
      'import runpy, sys; sys.path.insert(0, sys.argv[1]); runpy.run_path(sys.argv[2], run_name="__main__")',
      dirname(ofdSmokePath),
      ofdSmokePath,
    ])
    assert.equal(JSON.parse(ofdSmoke.stdout).ok, true)

    // Verify TemplatePage label merging + warnings on heuristic pageText extraction
    const tplCheck = await runFile(runtime.python, [
      '-I', '-B', '-c',
      [
        'import json, pathlib, sys, zipfile',
        'sys.path.insert(0, sys.argv[1])',
        'from ofd_tools import ofd_extract_invoice',
        'p = pathlib.Path(sys.argv[2]) / "tpl.ofd"',
        'with zipfile.ZipFile(p, "w") as zf:',
        '  zf.writestr("OFD.xml", """<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016"><ofd:DocBody><ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot></ofd:DocBody></ofd:OFD>""")',
        '  zf.writestr("Doc_0/Document.xml", """<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016"><ofd:CommonData><ofd:TemplatePage ID="10" BaseLoc="Tpls/Tpl_0/Content.xml"/></ofd:CommonData><ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages></ofd:Document>""")',
        '  zf.writestr("Doc_0/Tpls/Tpl_0/Content.xml", """<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016"><ofd:Content><ofd:Layer ID="1"><ofd:TextObject ID="1" Boundary="10 10 30 5"><ofd:TextCode X="0" Y="4">发票号码：</ofd:TextCode></ofd:TextObject><ofd:TextObject ID="2" Boundary="10 20 30 5"><ofd:TextCode X="0" Y="4">价税合计（小写）</ofd:TextCode></ofd:TextObject></ofd:Layer></ofd:Content></ofd:Page>""")',
        '  zf.writestr("Doc_0/Pages/Page_0/Content.xml", """<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016"><ofd:Template TemplateID="10"/><ofd:Content><ofd:Layer ID="2"><ofd:TextObject ID="3" Boundary="42 10 40 5"><ofd:TextCode X="0" Y="4">26889900</ofd:TextCode></ofd:TextObject><ofd:TextObject ID="4" Boundary="42 20 40 5"><ofd:TextCode X="0" Y="4">¥500.00</ofd:TextCode></ofd:TextObject></ofd:Layer></ofd:Content></ofd:Page>""")',
        'res = ofd_extract_invoice(str(p))',
        'assert res["invoiceNumber"] == "26889900" and res["totalAmount"] == 500.0 and res["recognized"] is True',
        'assert "warnings" in res',
        'print(json.dumps({"ok": True}))',
      ].join('\n'),
      dirname(ofdSmokePath),
      temp,
    ])
    assert.deepEqual(JSON.parse(tplCheck.stdout), { ok: true })

    // 2. Install doc-search (isolated pypdf venv + SQLite FTS5) and run smoke (includes single-char + stale-index cleanup)
    const dsOp = await service.waitForOperation(service.startAction(base, 'doc-search', 'install').id)
    assert.equal(dsOp.status, 'ready', dsOp.error)
    const dsEntry = service.ledger.get('doc-search')
    assert.equal(dsEntry.version, '1.0.2')
    assert.ok(dsEntry.auxRuntime?.python)
    const dsSmokePath = join(home, 'skills', 'doc-search', 'scripts', 'doc_search_smoke.py')
    const dsSmoke = await runFile(dsEntry.auxRuntime.python, [
      '-I', '-B', '-c',
      'import runpy, sys; sys.path.insert(0, sys.argv[1]); runpy.run_path(sys.argv[2], run_name="__main__")',
      dirname(dsSmokePath),
      dsSmokePath,
    ])
    const dsOut = JSON.parse(dsSmoke.stdout)
    assert.equal(dsOut.ok, true)
    assert.equal(dsOut.filesIndexed, 6)
    assert.equal(dsOut.singleCharHits, 1)

    // 3. Clean uninstall of both skills
    for (const id of ['ofd-tools', 'doc-search']) {
      const rmOp = await service.waitForOperation(service.startAction(base, id, 'uninstall').id)
      assert.equal(rmOp.status, 'ready', rmOp.error)
      assert.equal(service.ledger.get(id), undefined)
      await assert.rejects(access(join(home, 'skills', id)), err => err.code === 'ENOENT')
    }
  } finally {
    await service.dispose()
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await rm(temp, { recursive: true, force: true })
  }
})
