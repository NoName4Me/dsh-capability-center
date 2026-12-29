import { useEffect, useState } from "react"
import { Check, CheckCircle2, Globe, Pencil, Plus, RotateCcw, Sparkles, Tag, X } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@ui/components/ui/badge"
import { Button } from "@ui/components/ui/button"
import { Input } from "@ui/components/ui/input"
import { Label } from "@ui/components/ui/label"
import { Switch } from "@ui/components/ui/switch"
import type { AdminSettings } from "../types"

const DEFAULT_PRESETS = ["文档办公", "信息检索", "图像识字", "数据处理", "效率工具"]

export interface SaveSettingsPayload {
  catalogUrl: string
  scenarioPresets: string[]
  llm: {
    enabled: boolean
    baseUrl: string
    model: string
    apiKey?: string
    clearApiKey?: boolean
  }
}

interface SettingsViewProps {
  settings: AdminSettings | null
  suggestedUrl: string | null
  onSaveSettings: (payload: SaveSettingsPayload) => Promise<void>
  onTestLlm: (payload: { baseUrl: string; model: string; apiKey?: string; clearApiKey?: boolean }) => Promise<{ ok: boolean; model: string; reply: string; latencyMs: number }>
  onRenameScenario: (oldTag: string, newTag: string) => Promise<void>
  onDeleteScenario: (tag: string, removeFromCapabilities: boolean) => Promise<void>
}

export function SettingsView({
  settings,
  suggestedUrl,
  onSaveSettings,
  onTestLlm,
  onRenameScenario,
  onDeleteScenario,
}: SettingsViewProps) {
  const [catalogUrl, setCatalogUrl] = useState(settings?.catalogUrl ?? "")
  const [presets, setPresets] = useState<string[]>(settings?.scenarioPresets ?? DEFAULT_PRESETS)
  const [newPreset, setNewPreset] = useState("")
  const [editingTag, setEditingTag] = useState<string | null>(null)
  const [editingValue, setEditingValue] = useState("")
  const [pendingDeleteTag, setPendingDeleteTag] = useState<string | null>(null)
  const [tagActionBusy, setTagActionBusy] = useState(false)
  const [llmEnabled, setLlmEnabled] = useState(settings?.llm.enabled ?? false)
  const [llmBaseUrl, setLlmBaseUrl] = useState(settings?.llm.baseUrl ?? "")
  const [llmModel, setLlmModel] = useState(settings?.llm.model ?? "")
  const [llmApiKey, setLlmApiKey] = useState("")
  const [clearApiKey, setClearApiKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testingLlm, setTestingLlm] = useState(false)
  const [llmTestResult, setLlmTestResult] = useState<string | null>(null)

  const persistedPresets = settings?.scenarioPresets ?? DEFAULT_PRESETS
  const scenarioCounts = settings?.scenarioCounts ?? {}

  const syncKey = JSON.stringify(settings)
  useEffect(() => {
    if (!settings) return
    setCatalogUrl(settings.catalogUrl)
    setPresets(settings.scenarioPresets)
    setLlmEnabled(settings.llm.enabled)
    setLlmBaseUrl(settings.llm.baseUrl)
    setLlmModel(settings.llm.model)
    setLlmApiKey("")
    setClearApiKey(false)
    setEditingTag(null)
    setPendingDeleteTag(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncKey])

  function addPreset() {
    const trimmed = newPreset.trim()
    if (!trimmed) return
    if (trimmed.length > 24) {
      toast.error("单个场景标签不能超过 24 个字符")
      return
    }
    if (!presets.includes(trimmed)) {
      setPresets(prev => [...prev, trimmed])
    }
    setNewPreset("")
  }

  function startRename(tag: string) {
    setPendingDeleteTag(null)
    setEditingTag(tag)
    setEditingValue(tag)
  }

  async function confirmRename(oldTag: string) {
    const nextTag = editingValue.trim()
    if (!nextTag) {
      toast.error("新分类名称不能为空")
      return
    }
    if (nextTag.length > 24) {
      toast.error("单个场景标签不能超过 24 个字符")
      return
    }
    if (nextTag === oldTag) {
      setEditingTag(null)
      return
    }
    if (!persistedPresets.includes(oldTag)) {
      setPresets(prev => {
        const mapped = prev.map(item => (item === oldTag ? nextTag : item))
        return [...new Set(mapped)]
      })
      setEditingTag(null)
      return
    }
    if (tagActionBusy) return
    setTagActionBusy(true)
    try {
      await onRenameScenario(oldTag, nextTag)
      setEditingTag(null)
    } finally {
      setTagActionBusy(false)
    }
  }

  async function requestDeletePreset(tag: string) {
    if (presets.length <= 1) {
      toast.error("请至少保留 1 个标准业务场景标签")
      return
    }
    if (!persistedPresets.includes(tag)) {
      setPresets(prev => prev.filter(item => item !== tag))
      return
    }
    const count = scenarioCounts[tag] ?? 0
    if (count > 0) {
      setEditingTag(null)
      setPendingDeleteTag(tag)
      return
    }
    if (tagActionBusy) return
    setTagActionBusy(true)
    try {
      await onDeleteScenario(tag, false)
    } finally {
      setTagActionBusy(false)
    }
  }

  async function confirmDeletePreset(tag: string, removeFromCapabilities: boolean) {
    if (tagActionBusy) return
    setTagActionBusy(true)
    try {
      await onDeleteScenario(tag, removeFromCapabilities)
      setPendingDeleteTag(null)
    } finally {
      setTagActionBusy(false)
    }
  }

  async function handleSave() {
    if (saving) return
    setSaving(true)
    try {
      await onSaveSettings({
        catalogUrl: catalogUrl.trim(),
        scenarioPresets: presets,
        llm: {
          enabled: llmEnabled,
          baseUrl: llmBaseUrl.trim(),
          model: llmModel.trim(),
          ...(llmApiKey.trim() ? { apiKey: llmApiKey.trim() } : {}),
          ...(clearApiKey ? { clearApiKey: true } : {}),
        },
      })
      setLlmApiKey("")
      setClearApiKey(false)
    } finally {
      setSaving(false)
    }
  }

  async function handleTestLlm() {
    if (testingLlm) return
    setTestingLlm(true)
    setLlmTestResult(null)
    try {
      const result = await onTestLlm({
        baseUrl: llmBaseUrl.trim(),
        model: llmModel.trim(),
        ...(llmApiKey.trim() ? { apiKey: llmApiKey.trim() } : {}),
        ...(clearApiKey ? { clearApiKey: true } : {}),
      })
      const message = `连接成功（${result.latencyMs} ms，模型 ${result.model}）`
      setLlmTestResult(message)
      toast.success(message)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setLlmTestResult(null)
      toast.error(message)
    } finally {
      setTestingLlm(false)
    }
  }

  const pendingDeleteCount = pendingDeleteTag ? (scenarioCounts[pendingDeleteTag] ?? 0) : 0

  return (
    <div className="max-w-4xl space-y-5">
      {/* 1. 终端分发服务器地址 */}
      <section className="dsh-surface space-y-4 p-5 md:p-6">
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-border bg-secondary text-secondary-foreground">
            <Globe className="size-4.5" />
          </span>
          <div className="min-w-0">
            <h2 className="text-base font-semibold">终端默认分发服务器地址</h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              配置终端首次安装引导包（<code className="dsh-code">dsh-cc-bootstrap.tgz</code>）时自动写入的默认能力中心地址。修改保存后，新下载的引导包会立即自动嵌入新地址；留空时回退到启动环境变量 <code className="dsh-code">CAPABILITY_CENTER_CATALOG_URL</code>。
            </p>
          </div>
        </div>

        <div className="space-y-2">
          <Label htmlFor="settings-catalog-url" className="text-xs font-medium">分发服务器 URL</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="settings-catalog-url"
              value={catalogUrl}
              onChange={event => setCatalogUrl(event.target.value)}
              placeholder="填写完整服务地址（含协议、主机与端口）"
              className="max-w-xl"
            />
            {suggestedUrl && catalogUrl.trim() !== suggestedUrl && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setCatalogUrl(suggestedUrl)}
              >
                填入局域网地址
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>
              当前生效地址：
              <code className="dsh-code ml-1 text-foreground">
                {settings?.effectiveCatalogUrl || "未配置（由终端首次进入时手动填写）"}
              </code>
            </span>
            {settings?.envCatalogUrl && (
              <span>
                环境变量默认值：<code className="dsh-code ml-1">{settings.envCatalogUrl}</code>
              </span>
            )}
          </div>
        </div>
      </section>

      {/* 2. 标准业务场景标签预设与生命周期治理 */}
      <section className="dsh-surface space-y-4 p-5 md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-border bg-secondary text-secondary-foreground">
              <Tag className="size-4.5" />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-semibold">标准业务分类字典</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                普通员工在能力中心默认按业务分类浏览。这里维护生产环境的标准一级分类：支持查看引用数量、重命名同步更新所有关联能力，以及删除时按需级联清理。大模型推荐标签也会严格从此列表中挑选，不会凭空造新标签。
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setPresets([...DEFAULT_PRESETS])}
          >
            <RotateCcw className="size-3.5" />
            恢复默认预设
          </Button>
        </div>

        <div className="flex flex-wrap gap-2">
          {presets.map(tag => {
            const count = scenarioCounts[tag] ?? 0
            const isEditing = editingTag === tag
            if (isEditing) {
              return (
                <div
                  key={tag}
                  className="inline-flex items-center gap-1 rounded-lg border border-primary bg-card px-1.5 py-0.5"
                >
                  <input
                    type="text"
                    value={editingValue}
                    autoFocus
                    disabled={tagActionBusy}
                    onChange={event => setEditingValue(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === "Enter") {
                        event.preventDefault()
                        void confirmRename(tag)
                      } else if (event.key === "Escape") {
                        setEditingTag(null)
                      }
                    }}
                    className="h-6 w-28 bg-transparent px-1 text-xs outline-none"
                  />
                  <button
                    type="button"
                    aria-label="确认重命名"
                    disabled={tagActionBusy}
                    className="rounded p-0.5 text-[var(--success)] hover:bg-accent"
                    onClick={() => void confirmRename(tag)}
                  >
                    <Check className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="取消重命名"
                    disabled={tagActionBusy}
                    className="rounded p-0.5 text-muted-foreground hover:bg-accent"
                    onClick={() => setEditingTag(null)}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              )
            }
            return (
              <Badge key={tag} variant="secondary" className="gap-1.5 px-2.5 py-1 text-xs">
                <span>{tag}</span>
                <span className="rounded bg-background/70 px-1 text-[10px] font-normal text-muted-foreground tabular-nums">
                  {count}
                </span>
                <button
                  type="button"
                  aria-label={`重命名分类 ${tag}`}
                  title="重命名并同步到关联能力"
                  disabled={tagActionBusy}
                  className="rounded-full p-0.5 text-muted-foreground hover:bg-black/10 hover:text-foreground"
                  onClick={() => startRename(tag)}
                >
                  <Pencil className="size-3" />
                </button>
                <button
                  type="button"
                  aria-label={`删除分类 ${tag}`}
                  title="删除分类"
                  disabled={tagActionBusy}
                  className="rounded-full p-0.5 text-muted-foreground hover:bg-black/10 hover:text-destructive"
                  onClick={() => void requestDeletePreset(tag)}
                >
                  <X className="size-3" />
                </button>
              </Badge>
            )
          })}
        </div>

        {pendingDeleteTag && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs">
            <span className="text-foreground">
              分类「<strong>{pendingDeleteTag}</strong>」当前有 <strong>{pendingDeleteCount}</strong> 个能力正在使用，请选择删除方式：
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                disabled={tagActionBusy}
                onClick={() => void confirmDeletePreset(pendingDeleteTag, false)}
              >
                仅从预设移除
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className="h-7 px-2.5 text-xs"
                disabled={tagActionBusy}
                onClick={() => void confirmDeletePreset(pendingDeleteTag, true)}
              >
                删除并从能力中级联移除
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                disabled={tagActionBusy}
                onClick={() => setPendingDeleteTag(null)}
              >
                取消
              </Button>
            </div>
          </div>
        )}

        <div className="flex max-w-sm items-center gap-2">
          <Input
            value={newPreset}
            onChange={event => setNewPreset(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter") {
                event.preventDefault()
                addPreset()
              }
            }}
            placeholder="新增业务分类（如：财务合规）后点击底部保存"
            className="h-9 text-sm"
          />
          <Button type="button" size="sm" variant="outline" className="h-9 shrink-0" onClick={addPreset}>
            <Plus className="size-4" />
            添加
          </Button>
        </div>
      </section>

      {/* 3. 大模型运营辅助（可选） */}
      <section className="dsh-surface space-y-4 p-5 md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-border bg-secondary text-secondary-foreground">
              <Sparkles className="size-4.5" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold">大模型运营辅助（标签与提示词建议，可选）</h2>
                <Badge variant={llmEnabled ? "success" : "secondary"}>
                  {llmEnabled ? "已启用" : "未启用"}
                </Badge>
              </div>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                接入 OpenAI 兼容接口（如内网 vLLM / Ollama / DeepSeek API）后，上传或编辑能力时可一键获取两项辅助：严格基于上方标准字典推荐业务分类，以及生成面向普通员工的「去使用」业务试用提示词。所有 AI 结果均仅作为建议展示，需管理员点击采纳，不会自动覆盖。纯离线环境保持关闭即可。
              </p>
            </div>
          </div>
          <Switch
            id="settings-llm-enabled"
            checked={llmEnabled}
            onCheckedChange={setLlmEnabled}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="settings-llm-base-url" className="text-xs font-medium">接口 Base URL（OpenAI 兼容）</Label>
            <Input
              id="settings-llm-base-url"
              value={llmBaseUrl}
              onChange={event => setLlmBaseUrl(event.target.value)}
              placeholder="填写 OpenAI 兼容接口根地址（通常以 /v1 结尾）"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="settings-llm-model" className="text-xs font-medium">模型名称</Label>
            <Input
              id="settings-llm-model"
              value={llmModel}
              onChange={event => setLlmModel(event.target.value)}
              placeholder="例如 deepseek-chat 或 qwen2.5:14b"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="settings-llm-api-key" className="text-xs font-medium">
              API Key（本地免鉴权服务可留空）
            </Label>
            {settings?.llm.hasApiKey && (
              <div className="flex items-center gap-2 text-xs">
                <Badge variant="outline" className="dsh-code font-normal">
                  已保存：{settings.llm.apiKeyMasked}
                </Badge>
                <label className="flex cursor-pointer items-center gap-1 text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={clearApiKey}
                    onChange={event => setClearApiKey(event.target.checked)}
                  />
                  清除已保存密钥
                </label>
              </div>
            )}
          </div>
          <Input
            id="settings-llm-api-key"
            type="password"
            autoComplete="new-password"
            value={llmApiKey}
            disabled={clearApiKey}
            onChange={event => setLlmApiKey(event.target.value)}
            placeholder={settings?.llm.hasApiKey ? "留空则保留当前已保存的密钥" : "输入 Bearer API Key"}
            className="max-w-xl"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={testingLlm || !llmBaseUrl.trim() || !llmModel.trim()}
            onClick={() => void handleTestLlm()}
          >
            <Sparkles className="size-3.5" />
            {testingLlm ? "正在测试连接…" : "测试大模型连接"}
          </Button>
          {llmTestResult && (
            <span className="inline-flex items-center gap-1 text-xs text-[var(--success)]">
              <CheckCircle2 className="size-3.5" />
              {llmTestResult}
            </span>
          )}
        </div>
      </section>

      <div className="flex justify-end">
        <Button type="button" disabled={saving} onClick={() => void handleSave()}>
          {saving ? "正在保存…" : "保存系统设置"}
        </Button>
      </div>
    </div>
  )
}
