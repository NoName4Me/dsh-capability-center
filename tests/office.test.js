import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { CoreService } from '../apps/dsh-plugin/core/service.js'
import { readBoundedUrl } from '../apps/dsh-plugin/bootstrap/lib/http-transport.js'
import {
  catalog,
  createZip,
  createVenv,
  dist,
  fakeContext,
  python,
  readCatalog,
  root,
  runtimeSkills,
  startFileServer,
  tempRoot,
} from './helpers.js'

const runFile = promisify(execFile)

function serviceFor(home, context, faultInjection) {
  return new CoreService(context, {
    version: '0.3.2',
    dataRoot: join(home, 'capability-center'),
    http: { readBoundedUrl },
    dshHome: home,
    faultInjection,
  })
}

async function wait(service, operation) {
  return await service.waitForOperation(operation.id)
}

async function installOffice(service, base) {
  return await wait(service, service.startAction(base, 'office-enhancement', 'install'))
}

async function officeServer() {
  const built = await readCatalog()
  const routes = new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog(built.items)))],
  ])
  for (const item of built.items) {
    if (item.artifact !== undefined) {
      routes.set(`/${item.artifact.path}`, await readFile(join(dist, item.artifact.path)))
    }
    for (const asset of item.runtime?.assets ?? []) {
      routes.set(`/${asset.path}`, await readFile(join(dist, asset.path)))
    }
  }
  return await startFileServer(routes)
}

async function baseRuntime(directory) {
  return await createVenv(directory, { systemSitePackages: true })
}

test('Office 1.2.0 installs as one skill, creates an isolated runtime, and can reuse and remove it', async () => {
  const temp = await tempRoot('capability-center-office-direct-')
  const home = join(temp, 'home')
  const runtime = await baseRuntime(join(temp, 'base'))
  const skills = runtimeSkills()
  const service = serviceFor(home, fakeContext({ runtime, skills }))
  const server = await officeServer()
  try {
    await service.initialize()
    const installed = await installOffice(service, server.base)
    assert.equal(installed.status, 'ready', installed.error)
    assert.equal(installed.activation, 'applied')

    const entry = service.ledger.get('office-enhancement')
    assert.equal(entry.type, 'skill')
    assert.equal(entry.version, '1.2.0')
    assert.equal(entry.hidden, undefined)
    assert.equal(service.ledger.get('office-enhancement-skill'), undefined)
    assert.equal(service.ledger.get('python-pypdf'), undefined)
    assert.equal(entry.latestHealth.status, 'ready')
    assert.ok(entry.auxRuntime?.python)

    const skill = await skills.get('office-enhancement')
    assert.ok(skill.content.includes('# Office 增强'))
    assert.ok(skill.content.includes('能力专用 Python 解释器'))
    assert.ok(skill.content.includes(entry.auxRuntime.python))

    await assert.rejects(
      access(join(home, 'skills', 'office-enhancement', 'scripts', '__pycache__')),
      error => error.code === 'ENOENT',
    )

    const probe = await runFile(entry.auxRuntime.python, [
      '-I',
      '-c',
      [
        'import importlib.metadata as metadata',
        'import docx, openpyxl, pptx, pypdf',
        'print("|".join([',
        '  metadata.version("pypdf"),',
        '  metadata.version("python-docx"),',
        '  metadata.version("openpyxl"),',
        '  metadata.version("python-pptx"),',
        ']))',
      ].join('\n'),
    ])
    assert.equal(probe.stdout.trim(), '7.1.0|1.2.0|3.1.5|1.0.2')

    const smokePath = join(home, 'skills', 'office-enhancement', 'scripts', 'office_smoke.py')
    const smoke = await runFile(entry.auxRuntime.python, [
      '-I',
      '-B',
      '-c',
      'import runpy, sys; sys.path.insert(0, sys.argv[1]); runpy.run_path(sys.argv[2], run_name="__main__")',
      dirname(smokePath),
      smokePath,
    ])
    const smokeResult = JSON.parse(smoke.stdout)
    assert.deepEqual(smokeResult.packages, {
      'python-docx': '1.2.0',
      openpyxl: '3.1.5',
      'python-pptx': '1.0.2',
      pypdf: '7.1.0',
    })
    assert.equal(smokeResult.operations.pdfPages, 2)
    assert.ok(smokeResult.operations.xlsxDiffRows >= 1)
    assert.equal(smokeResult.operations.pptxSlides, 1)

    await assert.rejects(
      runFile(runtime.python, ['-I', '-c', 'import pypdf']),
      error => error.code !== 0,
    )

    server.routes.delete(`/${entry.manifest.artifact.path}`)
    server.routes.delete(`/${entry.manifest.runtime.assets[0].path}`)
    const reused = await installOffice(service, server.base)
    assert.equal(reused.status, 'ready', reused.error)

    const removed = await wait(service, service.startAction(
      server.base,
      'office-enhancement',
      'uninstall',
    ))
    assert.equal(removed.status, 'ready', removed.error)
    assert.equal(service.ledger.get('office-enhancement'), undefined)
    assert.equal(await skills.get('office-enhancement'), undefined)
    await assert.rejects(
      access(join(home, 'skills', 'office-enhancement')),
      error => error.code === 'ENOENT',
    )
    await assert.rejects(access(entry.auxRuntime.directory), error => error.code === 'ENOENT')
  } finally {
    await service.dispose()
    await server.close()
    await rm(temp, { recursive: true, force: true })
  }
})

test('Office 1.2.0 packages safe native routing and rejects active OOXML content', async () => {
  const temp = await tempRoot('capability-center-office-native-')
  const home = join(temp, 'home')
  const runtime = await baseRuntime(join(temp, 'base'))
  const skills = runtimeSkills()
  const service = serviceFor(home, fakeContext({ runtime, skills }))
  const server = await officeServer()
  try {
    await service.initialize()
    const installed = await installOffice(service, server.base)
    assert.equal(installed.status, 'ready', installed.error)

    const scripts = join(home, 'skills', 'office-enhancement', 'scripts')
    const nativePath = join(scripts, 'office_native.py')
    await access(nativePath)
    await access(join(scripts, 'office_native.ps1'))
    const powershell = await readFile(join(scripts, 'office_native.ps1'), 'utf8')
    assert.match(powershell, /Get-OpenDocumentCount/u)
    assert.match(powershell, /already open documents/u)
    assert.match(powershell, /Release-NativeReference/u)
    assert.match(powershell, /Assert-NoExistingNativeProcess/u)
    assert.match(powershell, /matching application is already running/u)
    assert.match(powershell, /\$workbook\.Connections/u)
    assert.match(powershell, /\$connection\.Delete\(\)/u)
    const skill = await skills.get('office-enhancement')
    assert.match(skill.content, /CAPABILITY_CENTER_OFFICE_BACKEND/u)
    assert.match(skill.content, /office_native\.py/u)

    const officeEntry = service.ledger.get('office-enhancement')
    const routingProbe = await runFile(officeEntry.auxRuntime.python, [
      '-I',
      '-B',
      '-c',
      [
        'import json, pathlib, sys, zipfile',
        'sys.path.insert(0, sys.argv[1])',
        'import office_native as native',
        'assert native.backend_candidates("auto", "word", pathlib.Path("a.docx")) == ["office", "wps"]',
        'assert native.backend_candidates("auto", "word", pathlib.Path("a.wps")) == ["wps", "office"]',
        'assert native.backend_candidates("office", "excel", pathlib.Path("a.xlsx")) == ["office"]',
        'chosen = native.choose_backend([',
        '  {"backend": "office", "available": False},',
        '  {"backend": "wps", "available": True},',
        '])',
        'assert chosen["backend"] == "wps"',
        'with pathlib.Path(sys.argv[2]).open("wb") as handle:',
        '  pass',
        'active = pathlib.Path(sys.argv[2])',
        'with zipfile.ZipFile(active, "w", zipfile.ZIP_DEFLATED) as archive:',
        '  archive.writestr("[Content_Types].xml", "<Types/>")',
        '  archive.writestr("word/document.xml", "<w:document xmlns:w=\\"urn:w\\"/>")',
        '  archive.writestr("word/vbaProject.bin", b"macro")',
        'try:',
        '  native.reject_active_content(active)',
        'except native.OfficeNativeError as error:',
        '  assert "macro" in str(error) or "active" in str(error)',
        'else:',
        '  raise AssertionError("macro-enabled OOXML was accepted")',
        'print(json.dumps({"routing": "ok", "activeContent": "rejected"}))',
      ].join('\n'),
      scripts,
      join(temp, 'macro.docx'),
    ])
    assert.deepEqual(JSON.parse(routingProbe.stdout), {
      routing: 'ok',
      activeContent: 'rejected',
    })

    const legacyPath = join(temp, 'legacy.doc')
    await createZip(legacyPath, { 'legacy.txt': 'not a legacy document' })
    const legacyProbe = await runFile(officeEntry.auxRuntime.python, [
      '-I',
      '-B',
      '-c',
      [
        'import sys',
        'sys.path.insert(0, sys.argv[1])',
        'import office_native as native',
        'try:',
        '  native.execute_native("docx-update-fields", sys.argv[2], sys.argv[3], backend="builtin")',
        'except native.OfficeNativeError as error:',
        '  assert "builtin backend" in str(error)',
        'else:',
        '  raise AssertionError("builtin route unexpectedly launched native automation")',
      ].join('\n'),
      scripts,
      legacyPath,
      join(temp, 'legacy-output.docx'),
    ])
    assert.equal(legacyProbe.stderr, '')

    const builtinProbe = await runFile(officeEntry.auxRuntime.python, [
      '-B',
      nativePath,
      'probe',
      '--backend',
      'builtin',
    ])
    assert.equal(JSON.parse(builtinProbe.stdout).mode, 'builtin')
  } finally {
    await service.dispose()
    await server.close()
    await rm(temp, { recursive: true, force: true })
  }
})

test('Office native executor uses the probed backend, rejects unsafe output, and preserves the source', async () => {
  const temp = await tempRoot('capability-center-office-native-executor-')
  const source = join(temp, 'source.docx')
  const output = join(temp, 'result.docx')
  try {
    await createZip(source, {
      '[Content_Types].xml': '<Types/>',
      'word/document.xml': '<w:document xmlns:w="urn:w"/>',
    })
    const probe = await runFile(python, [
      '-I',
      '-B',
      '-c',
      [
        'import json, pathlib, shutil, sys, types, zipfile',
        'sys.path.insert(0, sys.argv[1])',
        'import office_native as native',
        'calls = []',
        'def runner(payload, timeout):',
        '  calls.append((payload, timeout))',
        '  if payload["action"] == "probe":',
        '    return {"results": [',
        '      {"backend": "office", "available": False, "error": "not installed"},',
        '      {"backend": "wps", "available": True, "progId": "KWPS.Application", "version": "12"}',
        '    ]}',
        '  assert payload["backend"] == "wps"',
        '  assert pathlib.Path(payload["input"]).read_bytes() == pathlib.Path(sys.argv[2]).read_bytes()',
        '  shutil.copyfile(sys.argv[2], payload["output"])',
        '  return {"action": payload["action"]}',
        'native.sys.platform = "win32"',
        'result = native.execute_native(',
        '  "docx-update-fields", sys.argv[2], sys.argv[3], timeout=17, runner=runner',
        ')',
        'assert result["backend"] == "wps"',
        'assert result["automationVerifiedOnThisHost"] is False',
        'assert len(calls) == 2',
        'assert calls[1][0]["action"] == "docx-update-fields"',
        'assert pathlib.Path(sys.argv[3]).read_bytes() == pathlib.Path(sys.argv[2]).read_bytes()',
        'print(json.dumps(result))',
      ].join('\n'),
      join(root, 'capabilities', 'office-enhancement', 'scripts'),
      source,
      output,
    ])
    assert.equal(JSON.parse(probe.stdout).backend, 'wps')

    const failedOutput = join(temp, 'failed.docx')
    const failure = await runFile(python, [
      '-I',
      '-B',
      '-c',
      [
        'import sys',
        'sys.path.insert(0, sys.argv[1])',
        'import office_native as native',
        'def runner(payload, timeout):',
        '  if payload["action"] == "probe":',
        '    return {"results": [{"backend": "office", "available": True, "progId": "Word.Application"}]}',
        '  open(payload["output"], "wb").write(b"not an OOXML package")',
        '  return {}',
        'native.sys.platform = "win32"',
        'try:',
        '  native.execute_native("docx-update-fields", sys.argv[2], sys.argv[3], backend="office", runner=runner)',
        'except native.OfficeNativeError as error:',
        '  assert "valid docx" in str(error)',
        'else:',
        '  raise AssertionError("invalid native output was accepted")',
      ].join('\n'),
      join(root, 'capabilities', 'office-enhancement', 'scripts'),
      source,
      failedOutput,
    ])
    assert.equal(failure.stderr, '')
    await assert.rejects(access(failedOutput), error => error.code === 'ENOENT')
    assert.ok((await readFile(source)).byteLength > 0)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('Office install rollback removes both the skill and its isolated runtime', async () => {
  const temp = await tempRoot('capability-center-office-rollback-')
  const home = join(temp, 'home')
  const runtime = await baseRuntime(join(temp, 'base'))
  const skills = runtimeSkills()
  const service = serviceFor(
    home,
    fakeContext({ runtime, skills }),
    async (label, details) => {
      if (label === 'child-installed' && details.itemId === 'office-enhancement') {
        throw new Error('office fixture rollback')
      }
    },
  )
  const server = await officeServer()
  try {
    await service.initialize()
    const failed = await installOffice(service, server.base)
    assert.equal(failed.status, 'failed')
    assert.match(failed.error, /office fixture rollback/u)
    assert.deepEqual(service.ledger.list(), [])
    assert.equal(await skills.get('office-enhancement'), undefined)
    await assert.rejects(
      access(join(home, 'skills', 'office-enhancement')),
      error => error.code === 'ENOENT',
    )
    await assert.rejects(
      access(join(home, 'capability-center', 'runtimes', 'office-enhancement', '1.2.0')),
      error => error.code === 'ENOENT',
    )
  } finally {
    await service.dispose()
    await server.close()
    await rm(temp, { recursive: true, force: true })
  }
})
