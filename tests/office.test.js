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
    dataRoot: join(home, 'dsh-cc'),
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

test('Office 1.1.0 installs as one skill, creates an isolated runtime, and can reuse and remove it', async () => {
  const temp = await tempRoot('capability-center-office-direct-')
  const home = join(temp, 'home')
  const runtime = await baseRuntime(join(temp, 'base'))
  const skills = runtimeSkills()
  const service = serviceFor(home, fakeContext({ runtime, skills }))
  const server = await officeServer()
  try {
    const hostHadPypdf = await runFile(runtime.python, ['-I', '-c', 'import pypdf'])
      .then(() => true, () => false)
    await service.initialize()
    const installed = await installOffice(service, server.base)
    assert.equal(installed.status, 'ready', installed.error)
    assert.equal(installed.activation, 'applied')

    const entry = service.ledger.get('office-enhancement')
    assert.equal(entry.type, 'skill')
    assert.equal(entry.version, '1.1.2')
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

    if (hostHadPypdf) {
      const hostPypdf = await runFile(runtime.python, ['-I', '-c', 'import pypdf; print(pypdf.__file__)'])
      assert.ok(!hostPypdf.stdout.trim().startsWith(entry.auxRuntime.directory))
    } else {
      await assert.rejects(
        runFile(runtime.python, ['-I', '-c', 'import pypdf']),
        error => error.code !== 0,
      )
    }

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

test('Office 1.1.0 packages safe native routing and rejects active OOXML content', async () => {
  const temp = await tempRoot('capability-center-office-native-')
  const home = join(temp, 'home')
  const runtime = await baseRuntime(join(temp, 'base'))
  const skills = runtimeSkills()
  const service = serviceFor(home, fakeContext({ runtime, skills }))
  const server = await officeServer()
  try {
    const hostHadPypdf = await runFile(runtime.python, ['-I', '-c', 'import pypdf'])
      .then(() => true, () => false)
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
    const hostHadPypdf = await runFile(runtime.python, ['-I', '-c', 'import pypdf'])
      .then(() => true, () => false)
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
      access(join(home, 'dsh-cc', 'runtimes', 'office-enhancement', '1.1.2')),
      error => error.code === 'ENOENT',
    )
  } finally {
    await service.dispose()
    await server.close()
    await rm(temp, { recursive: true, force: true })
  }
})

test('Office 1.1.0 Word compare, proofreading QA, dynamic loops, and CLI error handling work offline', async () => {
  const temp = await tempRoot('capability-center-office-word-v11-')
  const scripts = join(root, 'capabilities', 'office-enhancement', 'scripts')
  try {
    const res = await runFile(python, [
      '-I',
      '-B',
      '-c',
      [
        'import base64, json, pathlib, subprocess, sys, zipfile',
        'sys.path.insert(0, sys.argv[1])',
        'from docx import Document',
        'from docx.shared import Inches, Pt',
        'from office_compare import docx_compare',
        'from office_tools import docx_fill',
        'from office_word import docx_qa',
        'root = pathlib.Path(sys.argv[2])',
        'cli = pathlib.Path(sys.argv[1]) / "office_tools.py"',
        'PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")',
        '(root / "img.png").write_bytes(PNG)',
        '',
        '# 0. CLI errors exit 2 with clean message (no double-import traceback)',
        'p_err = subprocess.run([sys.executable, "-B", str(cli), "docx", "compare", "--left", str(root / "missing.docx"), "--right", str(root / "missing2.docx"), "--output", str(root / "x.docx")], capture_output=True, text=True)',
        'assert p_err.returncode == 2 and p_err.stderr.startswith("office-tools:"), (p_err.returncode, p_err.stderr)',
        '',
        '# 1. Word compare preserves images, bold runs, and handles inserted table rows',
        'left = root / "doc_v1.docx"',
        'd1 = Document()',
        'p1 = d1.add_paragraph("第一条 总金额为人民币壹仟万元整。")',
        'r1 = p1.add_run("重点说明"); r1.bold = True',
        'p2 = d1.add_paragraph("图示：")',
        'p2.add_run().add_picture(str(root / "img.png"), width=Inches(0.5))',
        'p2.add_run("（旧版）")',
        'd1.add_paragraph("本段将被删除。")',
        't1 = d1.add_table(rows=2, cols=2)',
        't1.cell(0, 0).text = "项目"; t1.cell(0, 1).text = "数值"',
        't1.cell(1, 0).text = "甲"; t1.cell(1, 1).text = "100"',
        'd1.save(left)',
        '',
        'right = root / "doc_v2.docx"',
        'd2 = Document()',
        'p1b = d2.add_paragraph("第一条 总金额为人民币壹仟贰佰万元整。")',
        'r1b = p1b.add_run("重点说明"); r1b.bold = True',
        'p2b = d2.add_paragraph("图示：")',
        'p2b.add_run().add_picture(str(root / "img.png"), width=Inches(0.5))',
        'p2b.add_run("（新版）")',
        'd2.add_paragraph("新增结尾段落。")',
        't2 = d2.add_table(rows=3, cols=2)',
        't2.cell(0, 0).text = "项目"; t2.cell(0, 1).text = "数值"',
        't2.cell(1, 0).text = "新增行"; t2.cell(1, 1).text = "50"',
        't2.cell(2, 0).text = "甲"; t2.cell(2, 1).text = "120"',
        'd2.save(right)',
        '',
        'redline_out = root / "redline.docx"',
        'cmp_res = docx_compare(str(left), str(right), str(redline_out), author="审校", engine="python")',
        'assert cmp_res["engine"] == "python-text" and cmp_res["hasChanges"] is True',
        'assert cmp_res["wholeBlockReplacements"] == 1 and cmp_res["insertedRows"] == 1',
        'with zipfile.ZipFile(redline_out) as zf:',
        '  doc_xml = zf.read("word/document.xml").decode("utf-8")',
        'assert "<w:ins " in doc_xml and "<w:del " in doc_xml',
        'assert "<w:drawing" in doc_xml and "<w:b/>" in doc_xml',
        '',
        '# 2. Document QA (including unitless ¥ amount mismatch, ID/USCC, heading gap, placeholder)',
        'qa_doc = root / "draft.docx"',
        'dq = Document()',
        'dq.add_paragraph("一、概述")',
        'dq.add_paragraph("三、金额为人民币壹仟贰佰万元整（¥1,200,000.00）。")',
        'dq.add_paragraph("证件号：110105194912310029，信用代码：91110000100000001A。")',
        'dq.add_paragraph("备注说明：【待填】，，请补充（未闭合")',
        'dq.save(qa_doc)',
        'qa_report = root / "qa.json"',
        'qa_res = docx_qa(str(qa_doc), output=str(qa_report))',
        'cats = {item["category"] for item in qa_res["issues"]}',
        'assert "amount-mismatch" in cats, cats',
        'assert "invalid-id-card" in cats, cats',
        'assert "invalid-uscc" in cats, cats',
        'assert "heading-sequence" in cats, cats',
        'assert "unresolved-placeholder" in cats, cats',
        'assert "punctuation" in cats, cats',
        'assert qa_report.is_file()',
        '',
        '# 3. Dynamic table row loops + conditional blocks',
        'tpl = root / "report_tpl.docx"',
        'dt = Document()',
        'dt.add_paragraph("名称：{{title}}")',
        'dt.add_paragraph("{{#if includeNote}}")',
        'dt.add_paragraph("备注：{{note}}")',
        'dt.add_paragraph("{{/if}}")',
        'dt.add_paragraph("{{#unless includeNote}}")',
        'dt.add_paragraph("无备注")',
        'dt.add_paragraph("{{/unless}}")',
        'tbl = dt.add_table(rows=2, cols=3)',
        'tbl.cell(0, 0).text = "序号"; tbl.cell(0, 1).text = "名称"; tbl.cell(0, 2).text = "数值"',
        'tbl.cell(1, 0).text = "{{#items}}{{@index}}"',
        'tbl.cell(1, 1).text = "{{name}}"',
        'tbl.cell(1, 2).text = "{{value}}{{/items}}"',
        'tbl.cell(1, 1).paragraphs[0].runs[0].font.size = Pt(11)',
        'dt.save(tpl)',
        'data_file = root / "report_data.json"',
        'data_file.write_text(json.dumps({',
        '  "title": "季度汇总表",',
        '  "includeNote": True,',
        '  "note": "已复核",',
        '  "items": [{"name": "条目A", "value": "500"}, {"name": "条目B", "value": "300"}],',
        '}, ensure_ascii=False), encoding="utf-8")',
        'filled_out = root / "report_filled.docx"',
        'fill_res = docx_fill(str(tpl), str(filled_out), str(data_file))',
        'assert fill_res["status"] == "complete" and fill_res["expandedTables"] == {"items": 2}',
        'loaded = Document(str(filled_out))',
        'body_text = "\\n".join(p.text for p in loaded.paragraphs)',
        'assert "季度汇总表" in body_text and "已复核" in body_text and "无备注" not in body_text',
        'assert len(loaded.tables[0].rows) == 3',
        'assert loaded.tables[0].cell(1, 0).text == "1" and loaded.tables[0].cell(1, 1).text == "条目A"',
        'assert loaded.tables[0].cell(2, 0).text == "2" and loaded.tables[0].cell(2, 2).text == "300"',
        'print(json.dumps({"ok": True}))',
      ].join('\n'),
      scripts,
      temp,
    ])
    assert.deepEqual(JSON.parse(res.stdout), { ok: true })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('Office 1.1.0 Excel audit, styled split-by-column, and 3-sheet visual reconcile work offline', async () => {
  const temp = await tempRoot('capability-center-office-excel-v11-')
  const scripts = join(root, 'capabilities', 'office-enhancement', 'scripts')
  try {
    const res = await runFile(python, [
      '-I',
      '-B',
      '-c',
      [
        'import json, pathlib, sys',
        'sys.path.insert(0, sys.argv[1])',
        'from openpyxl import Workbook, load_workbook',
        'from openpyxl.styles import Font, PatternFill',
        'from office_excel import excel_audit, excel_reconcile, excel_split_by_column',
        'from office_tools import OfficeToolError',
        'root = pathlib.Path(sys.argv[2])',
        '',
        '# 1. Audit (merged headers, formula error, numeric-as-text, subtotal + grand total, non-additive rate)',
        'audit_xlsx = root / "sheet.xlsx"',
        'wb = Workbook()',
        'ws = wb.active',
        'ws.title = "数据"',
        'ws.merge_cells("A1:E1")',
        'ws["A1"] = "2026年数据汇总"',
        'ws.append(["编号", "部门", "数值A", "数值B", "比率"])',
        'ws["A2"].font = Font(bold=True, color="FFFFFF")',
        'ws["A2"].fill = PatternFill("solid", fgColor="1F4E78")',
        'ws.column_dimensions["B"].width = 22',
        'ws.append(["R001", "北京", 100, 10, 0.2])',
        'ws.append(["R002", "上海", "200.50", "#DIV/0!", 0.3])',
        'ws.append(["小计", "", 100, 10, 0.25])',
        'ws.append(["R003", "北京", 300, 30, 0.5])',
        'ws.append(["合计", "", 999, 40, 0.33])',
        'ws.row_dimensions[4].hidden = True',
        'wb.save(audit_xlsx)',
        '',
        'audit_res = excel_audit(str(audit_xlsx), output=str(root / "audit.json"))',
        'sheet_rep = audit_res["sheets"][0]',
        'assert sheet_rep["detectedHeaderRow"] == 2',
        'assert sheet_rep["headers"] == ["编号", "部门", "数值A", "数值B", "比率"]',
        'assert len(sheet_rep["formulaErrors"]) == 1 and sheet_rep["formulaErrors"][0]["error"] == "#DIV/0!"',
        'assert len(sheet_rep["numericTextCells"]) == 1 and sheet_rep["numericTextCells"][0]["cell"] == "C4"',
        'assert len(sheet_rep["totalMismatches"]) == 1 and sheet_rep["totalMismatches"][0]["cell"] == "C7"',
        'assert "比率" in sheet_rep["totalCheckSkippedColumns"]',
        'assert sheet_rep["hiddenRowsCount"] == 1',
        '',
        '# 2. Style-preserving split-by-column rejects formulas without allow-formula-shift and skips total rows',
        'try:',
        '  excel_split_by_column(str(audit_xlsx), "部门", str(root / "bad_split"), header_row=2, mode="formulas")',
        '  raise AssertionError("formulas split without allow_formula_shift was accepted")',
        'except OfficeToolError as err:',
        '  assert "allow-formula-shift" in str(err)',
        'split_dir = root / "depts"',
        'split_res = excel_split_by_column(str(audit_xlsx), "部门", str(split_dir), header_row=2, mode="values")',
        'assert split_res["groupCount"] == 2',
        'assert len(split_res["skippedRows"]) == 2',
        'bj_path = split_dir / "sheet-北京.xlsx"',
        'assert bj_path.is_file()',
        'bj_wb = load_workbook(bj_path)',
        'bj_ws = bj_wb["数据"]',
        'assert bj_ws["A1"].value == "2026年数据汇总"',
        'assert bj_ws["A2"].font.bold is True',
        'assert bj_ws.column_dimensions["B"].width == 22',
        'assert bj_ws.max_row == 4',
        'bj_wb.close()',
        '',
        '# 3. 3-sheet visual reconcile',
        'q1 = root / "q1.xlsx"',
        'w1 = Workbook(); s1 = w1.active',
        's1.append(["编号", "名称", "金额"])',
        's1.append(["C1", "甲", 1000])',
        's1.append(["C2", "乙", 2000])',
        'w1.save(q1)',
        'q2 = root / "q2.xlsx"',
        'w2 = Workbook(); s2 = w2.active',
        's2.append(["编号", "名称", "金额"])',
        's2.append(["C1", "甲", 800])',
        's2.append(["C3", "丙", 500])',
        'w2.save(q2)',
        'rec_out = root / "reconcile.xlsx"',
        'rec = excel_reconcile(str(q1), str(q2), str(rec_out), "编号", mode="values")',
        'assert rec["added"] == 1 and rec["removed"] == 1 and rec["changedRows"] == 1',
        'rec_wb = load_workbook(rec_out)',
        'assert rec_wb.sheetnames == ["汇总看板", "明细对比", "字段变更清单"]',
        'detail_ws = rec_wb["明细对比"]',
        'assert detail_ws["D2"].comment is not None and "1000" in detail_ws["D2"].comment.text',
        'rec_wb.close()',
        'print(json.dumps({"ok": True}))',
      ].join('\n'),
      scripts,
      temp,
    ])
    assert.deepEqual(JSON.parse(res.stdout), { ok: true })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('Office 1.1.0 PDF bookmarks, compact rotated pagination/watermark, heuristic tables, and native convert/compare work', async () => {
  const temp = await tempRoot('capability-center-office-pdf-v11-')
  const scripts = join(root, 'capabilities', 'office-enhancement', 'scripts')
  const runtime = await baseRuntime(join(temp, 'base'))
  const skills = runtimeSkills()
  const service = serviceFor(join(temp, 'home'), fakeContext({ runtime, skills }))
  const server = await officeServer()
  try {
    const hostHadPypdf = await runFile(runtime.python, ['-I', '-c', 'import pypdf'])
      .then(() => true, () => false)
    await service.initialize()
    const installed = await installOffice(service, server.base)
    assert.equal(installed.status, 'ready', installed.error)
    const officePy = service.ledger.get('office-enhancement').auxRuntime.python

    const res = await runFile(officePy, [
      '-I',
      '-B',
      '-c',
      [
        'import json, pathlib, shutil, sys, zipfile',
        'sys.path.insert(0, sys.argv[1])',
        'from pypdf import PdfReader, PdfWriter',
        'from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject, RectangleObject',
        'from office_pdf import pdf_extract_tables, pdf_merge_bookmarked, pdf_paginate, pdf_watermark',
        'import office_native as native',
        'root = pathlib.Path(sys.argv[2])',
        '',
        'def make_text_table_pdf(path, rows):',
        '  writer = PdfWriter()',
        '  page = writer.add_blank_page(width=595, height=842)',
        '  font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"), NameObject("/BaseFont"): NameObject("/Helvetica")})',
        '  page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)})})',
        '  ops = ["BT /F1 11 Tf"]',
        '  y = 760',
        '  xs = [60, 220, 380]',
        '  for row in rows:',
        '    for x, val in zip(xs, row):',
        '      ops.append(f"1 0 0 1 {x} {y} Tm ({val}) Tj")',
        '    y -= 24',
        '  ops.append("ET")',
        '  stream = DecodedStreamObject()',
        '  stream.set_data("\\n".join(ops).encode("ascii"))',
        '  page[NameObject("/Contents")] = writer._add_object(stream)',
        '  with path.open("wb") as fh: writer.write(fh)',
        '',
        'p1 = root / "01_Table.pdf"',
        'make_text_table_pdf(p1, [["ID", "Name", "Amount"], ["A01", "Alpha", "1000.00"], ["A02", "Beta", "2500.50"]])',
        'p2 = root / "02_Blank_Rotated.pdf"',
        'w = PdfWriter(); pg2 = w.add_blank_page(width=595, height=842); pg2.rotate(90); pg2.cropbox = RectangleObject((10, 10, 585, 832))',
        'with p2.open("wb") as fh: w.write(fh)',
        '',
        'merged = root / "merged.pdf"',
        'mres = pdf_merge_bookmarked([str(p1), str(p2)], str(merged), bookmarks=True)',
        'assert len(mres["bookmarks"]) == 2 and mres["bookmarks"][1]["page"] == 2',
        'assert len(PdfReader(str(merged)).outline) == 2',
        '',
        'marked = root / "marked.pdf"',
        'wres = pdf_watermark(str(merged), str(marked), "内部资料", tile=True, opacity=0.18)',
        'assert wres["pagesStamped"] == 2',
        'assert "Alpha" in (PdfReader(str(marked)).pages[0].extract_text() or "")',
        '',
        'numbered = root / "numbered.pdf"',
        'pres = pdf_paginate(str(marked), str(numbered), fmt="第 {page} 页 / 共 {total} 页")',
        'assert pres["pagesNumbered"] == 2',
        '',
        '# Verify 20-page CJK pagination stays compact (< 120 KB)',
        'big_in = root / "twenty.pdf"',
        'wb20 = PdfWriter()',
        'for _ in range(20): wb20.add_blank_page(595, 842)',
        'with big_in.open("wb") as fh: wb20.write(fh)',
        'big_out = root / "twenty_num.pdf"',
        'pdf_paginate(str(big_in), str(big_out))',
        'assert big_out.stat().st_size < 120 * 1024, big_out.stat().st_size',
        '',
        'tbl_xlsx = root / "tables.xlsx"',
        'tres = pdf_extract_tables(str(numbered), str(tbl_xlsx), fmt="xlsx")',
        'assert tres["experimental"] is True and tres["tablesExtracted"] == 1',
        'assert tres["scannedPagesLikely"] == [2]',
        'assert tres["tableChecks"][0]["numericColumnSums"]["Amount"] == "3500.50"',
        'tbl_json = root / "tables.json"',
        'pdf_extract_tables(str(numbered), str(tbl_json), fmt="json")',
        'payload = json.loads(tbl_json.read_text(encoding="utf-8"))',
        'assert payload["tables"][0]["data"][0] == ["ID", "Name", "Amount"]',
        '',
        '# Native convert .xls -> .xlsx and native compare mock verification',
        'legacy_xls = root / "legacy.xls"',
        'legacy_xls.write_bytes(b"mock-legacy-xls")',
        'valid_xlsx = root / "valid.xlsx"',
        'with zipfile.ZipFile(valid_xlsx, "w") as zf:',
        '  zf.writestr("[Content_Types].xml", "<Types/>")',
        '  zf.writestr("xl/workbook.xml", "<workbook/>")',
        'valid_docx = root / "valid.docx"',
        'with zipfile.ZipFile(valid_docx, "w") as zf:',
        '  zf.writestr("[Content_Types].xml", "<Types/>")',
        '  zf.writestr("word/document.xml", "<w:document xmlns:w=\\"urn:w\\"/>")',
        'def fake_runner(payload, timeout):',
        '  if payload["action"] == "probe":',
        '    prog = "Excel.Application" if payload["capability"] == "excel" else "Word.Application"',
        '    return {"results": [{"backend": "office", "available": True, "progId": prog, "version": "16"}]}',
        '  if payload["action"] == "convert-ooxml":',
        '    shutil.copyfile(valid_xlsx, payload["output"])',
        '    return {"action": "convert-ooxml"}',
        '  if payload["action"] == "docx-compare":',
        '    shutil.copyfile(valid_docx, payload["output"])',
        '    return {"action": "docx-compare"}',
        '  raise AssertionError(payload)',
        'native.sys.platform = "win32"',
        'conv_out = root / "converted.xlsx"',
        'cres = native.execute_native("convert-ooxml", str(legacy_xls), str(conv_out), backend="office", runner=fake_runner)',
        'assert cres["operation"] == "convert-ooxml" and conv_out.is_file()',
        'cmp_out = root / "native_cmp.docx"',
        'ncres = native.compare_native(str(valid_docx), str(valid_docx), str(cmp_out), backend="office", runner=fake_runner)',
        'assert ncres["engine"] == "native-office" and cmp_out.is_file()',
        'print(json.dumps({"ok": True}))',
      ].join('\n'),
      scripts,
      temp,
    ])
    assert.deepEqual(JSON.parse(res.stdout), { ok: true })
  } finally {
    await service.dispose()
    await server.close()
    await rm(temp, { recursive: true, force: true })
  }
})
