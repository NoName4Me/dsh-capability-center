export function fixtureCatalog({
  artifacts,
  ocrManifest,
  officeWheelSha256,
}) {
  return {
    schemaVersion: 2,
    name: 'DSH rc.2 内网能力目录',
    generatedFor: 'dsh-v0.2.1-rc.2',
    items: [
      {
        id: 'offline-ocr',
        type: 'plugin',
        name: '离线文字识别',
        version: ocrManifest.version,
        description: '在本机 CPU 上识别图片和扫描 PDF 的简体中文及英文印刷文字。',
        compatibility: { os: ['win32', 'darwin', 'linux'], arch: ['x64', 'arm64'], dsh: '0.2.1-rc.2' },
        artifact: artifacts.ocr,
        dependencies: [],
        install: { packageName: ocrManifest.name },
        checks: [{ type: 'plugin-bundle' }, { type: 'named-tool-readonly-call', tool: 'offline_ocr_check' }],
        usage: {
          steps: ['安装后在 DSH 对话中选择或提供本地文件，让模型使用 offline-ocr 技能。', '扫描 PDF 使用宿主的 Office 渲染技能逐页处理，可指定页码。'],
          inputs: 'PNG、JPEG 或宿主可渲染的 PDF 页面，支持简体中文和英文印刷文字。',
          output: 'UTF-8 纯文本，或含页码、词级坐标和 OCR 置信度的 JSON。',
          example: '请用离线文字识别读取这张截图，并把识别结果存为 UTF-8 文本。',
        },
        trial: { prompt: '请用 offline-ocr 技能识别我指定的本地图片。如果我还没提供文件，请先提示我添加一张 PNG 或 JPEG。' },
      },
      {
        id: 'office-enhancement',
        type: 'skill',
        name: 'Office 增强',
        version: '1.1.2',
        description: '本地处理 PDF、Word、Excel、PowerPoint：PDF 合并加书签、水印、页码与文字提取，Word 版本比对、中文校对与模板填充，Excel 结构检查、按列拆分与对比；Windows 上可调用本机 Office/WPS 转换旧格式。',
        compatibility: {
          os: ['win32', 'darwin', 'linux'],
          arch: ['x64', 'arm64'],
          dsh: '>=0.2.1-rc.2 <0.2.3',
          python: '>=3.11.0 <3.13.0',
        },
        artifact: artifacts.officeSkill,
        runtime: {
          python: {
            inheritBuiltin: true,
            requirements: [{
              name: 'pypdf',
              version: '7.1.0',
              hashes: [officeWheelSha256],
            }],
          },
          assets: [{
            name: 'wheelhouse',
            format: 'zip',
            path: artifacts.officeWheelhouse.path,
            sha256: artifacts.officeWheelhouse.sha256,
            bytes: artifacts.officeWheelhouse.bytes,
          }],
        },
        dependencies: [],
        checks: [
          { type: 'skill-discovery', name: 'office-enhancement' },
          { type: 'python-import', module: 'pypdf', version: '7.1.0' },
          { type: 'python-import', module: 'docx', version: '>=1.2.0' },
          { type: 'python-import', module: 'openpyxl', version: '>=3.1.5' },
          { type: 'python-import', module: 'pptx', version: '>=1.0.2' },
        ],
        usage: {
          steps: [
            '安装时创建隔离 Python 环境，只额外安装固定版本 pypdf。',
            '在对话中使用 office-enhancement 技能处理本地 PDF、Word、Excel 和 PowerPoint 文件。',
            'Windows 上需要域、公式或复杂排版保真时，安全探测并使用本机 Microsoft Office 或 WPS；不需要时继续使用 DSH 内置引擎。',
          ],
          inputs: '本地 PDF、Word、Excel、PowerPoint、WPS 对应格式、UTF-8 JSON 占位数据和本地图片。',
          output: '新的本地文件及可复核的操作摘要。',
          example: '合并两个 PDF，填充 Word 模板，或在 Windows 上用本机 Office/WPS 更新复杂域并导出 PDF。',
        },
        trial: {
          prompt: '请使用 office-enhancement 技能和技能末尾注入的 DSH_PYTHON，执行 scripts/office_smoke.py。\n本次试用只使用临时夹具，并如实报告版本与文件操作结果。',
        },
      },
    ],
  }
}
