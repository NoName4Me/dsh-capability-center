import { useEffect, useMemo, useState } from "react"
import { Plus, RotateCcw, Sparkles, X } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@ui/components/ui/badge"
import { Button } from "@ui/components/ui/button"
import { Input } from "@ui/components/ui/input"
import { Label } from "@ui/components/ui/label"
import { Switch } from "@ui/components/ui/switch"
import { cn } from "@ui/lib/utils"
import type { CapabilityOverride, VersionItem } from "../types"

export interface CapabilityMetadataSavePayload {
  scenarios?: string[] | null
  trialEnabled?: boolean | null
  trialPrompt?: string | null
  reset?: boolean
}

interface CapabilityMetadataEditorProps {
  capabilityId: string
  item: VersionItem
  override?: CapabilityOverride | null
  scenarioPresets: string[]
  llmEnabled: boolean
  isPublished: boolean
  compact?: boolean
  onSave: (id: string, payload: CapabilityMetadataSavePayload) => Promise<void>
  onSuggestTags: (id: string, item: VersionItem) => Promise<string[]>
  onSuggestTrial: (id: string, item: VersionItem) => Promise<string>
  onGoSettings?: () => void
}

function sameStringArray(a: string[], b: string[]) {
  if (a.length !== b.length) return false
  return a.every((val, idx) => val === b[idx])
}

export function CapabilityMetadataEditor({
  capabilityId,
  item,
  override,
  scenarioPresets,
  llmEnabled,
  isPublished,
  compact = false,
  onSave,
  onSuggestTags,
  onSuggestTrial,
  onGoSettings,
}: CapabilityMetadataEditorProps) {
  const packageScenarios = useMemo(
    () => (Array.isArray(item.scenarios) ? item.scenarios.filter(Boolean) : []),
    [item.scenarios],
  )
  const packageTrialPrompt = item.trial?.prompt?.trim() ?? ""
  const packageTrialEnabled = item.trial?.enabled !== false && packageTrialPrompt.length > 0

  const effectiveScenarios = override?.scenarios ?? packageScenarios
  const effectiveTrialPrompt = override?.trialPrompt ?? packageTrialPrompt
  const effectiveTrialEnabled = override?.trialEnabled ?? packageTrialEnabled

  const [scenarios, setScenarios] = useState<string[]>(effectiveScenarios)
  const [customTag, setCustomTag] = useState("")
  const [trialEnabled, setTrialEnabled] = useState<boolean>(effectiveTrialEnabled)
  const [trialPrompt, setTrialPrompt] = useState<string>(effectiveTrialPrompt)
  const [saving, setSaving] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [suggesting, setSuggesting] = useState(false)
  const [suggestedTags, setSuggestedTags] = useState<string[]>([])
  const [suggestingTrial, setSuggestingTrial] = useState(false)
  const [suggestedTrial, setSuggestedTrial] = useState<string>("")

  const syncKey = `${capabilityId}|${JSON.stringify(effectiveScenarios)}|${effectiveTrialEnabled}|${effectiveTrialPrompt}`
  useEffect(() => {
    setScenarios(effectiveScenarios)
    setTrialEnabled(effectiveTrialEnabled)
    setTrialPrompt(effectiveTrialPrompt)
    setSuggestedTags([])
    setSuggestedTrial("")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncKey])

  const hasOverride = Boolean(
    override && (
      override.scenarios !== null
      || override.trialEnabled !== null
      || override.trialPrompt !== null
    ),
  )

  const dirty = !sameStringArray(scenarios, effectiveScenarios)
    || trialEnabled !== effectiveTrialEnabled
    || trialPrompt.trim() !== effectiveTrialPrompt.trim()

  function toggleTag(tag: string) {
    setScenarios(prev => (
      prev.includes(tag) ? prev.filter(t => t !== tag) : [...prev, tag]
    ))
  }

  function addCustomTag() {
    const trimmed = customTag.trim()
    if (!trimmed) return
    if (trimmed.length > 24) {
      toast.error("单个标签不能超过 24 个字符")
      return
    }
    if (!scenarios.includes(trimmed)) {
      setScenarios(prev => [...prev, trimmed])
    }
    setCustomTag("")
  }

  async function handleSuggest() {
    if (suggesting) return
    setSuggesting(true)
    try {
      const tags = await onSuggestTags(capabilityId, item)
      setSuggestedTags(tags)
      if (tags.length === 0) {
        toast.info("大模型未从标准分类中匹配出建议标签")
      } else {
        toast.success(`已从标准分类中推荐 ${tags.length} 个标签，可按需点击采纳`)
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSuggesting(false)
    }
  }

  async function handleSuggestTrial() {
    if (suggestingTrial) return
    setSuggestingTrial(true)
    try {
      const prompt = await onSuggestTrial(capabilityId, item)
      if (!prompt.trim()) {
        toast.info("大模型未返回有效提示词建议")
      } else {
        setSuggestedTrial(prompt.trim())
        toast.success("已生成业务试用提示词建议，请确认后点击采纳")
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSuggestingTrial(false)
    }
  }

  async function handleSave() {
    if (saving) return
    const trimmedPrompt = trialPrompt.trim()
    if (trialEnabled && !trimmedPrompt) {
      toast.error("开启「去使用」前请填写试用提示词")
      return
    }
    setSaving(true)
    try {
      const scenariosPayload = sameStringArray(scenarios, packageScenarios) ? null : scenarios
      const trialEnabledPayload = trialEnabled === packageTrialEnabled ? null : trialEnabled
      const trialPromptPayload = trimmedPrompt === packageTrialPrompt ? null : (trimmedPrompt || null)
      await onSave(capabilityId, {
        scenarios: scenariosPayload,
        trialEnabled: trialEnabledPayload,
        trialPrompt: trialPromptPayload,
      })
    } finally {
      setSaving(false)
    }
  }

  async function handleReset() {
    if (resetting) return
    setResetting(true)
    try {
      await onSave(capabilityId, { reset: true })
    } finally {
      setResetting(false)
    }
  }

  return (
    <div className={cn("space-y-4", compact ? "rounded-lg border border-border bg-[var(--muted)]/30 p-3.5" : "dsh-surface p-5")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className={cn("font-semibold", compact ? "text-xs" : "text-sm")}>
              业务标签与「去使用」配置
            </h3>
            {hasOverride ? (
              <Badge variant="warning">已使用管理端覆写</Badge>
            ) : (
              <Badge variant="secondary">跟随能力包默认</Badge>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {isPublished
              ? "保存后会自动刷新目录修订号并重新签名，终端刷新或重新进入能力中心即可立即生效（含已安装能力）。"
              : "当前为草稿或未发布状态，保存后会在发布时随目录一起下发，不修改原始制品摘要。"}
          </p>
        </div>
        {hasOverride && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={resetting || saving}
            onClick={() => void handleReset()}
          >
            <RotateCcw className="size-3.5" />
            {resetting ? "恢复中…" : "恢复包默认"}
          </Button>
        )}
      </div>

      {/* 业务场景标签 */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label className="text-xs font-medium">业务场景标签</Label>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-muted-foreground">
              {packageScenarios.length > 0
                ? `包内自带：${packageScenarios.join("、")}`
                : "能力包未自带场景标签"}
            </span>
            {llmEnabled ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                disabled={suggesting}
                onClick={() => void handleSuggest()}
              >
                <Sparkles className="size-3.5" />
                {suggesting ? "正在分析…" : "AI 建议标签"}
              </Button>
            ) : onGoSettings ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[11px] text-muted-foreground"
                onClick={onGoSettings}
              >
                <Sparkles className="size-3" />
                在系统设置中开启 AI 建议
              </Button>
            ) : null}
          </div>
        </div>

        {/* 已选标签 */}
        <div className="flex flex-wrap items-center gap-1.5 min-h-8 rounded-lg border border-border bg-card px-2.5 py-1.5">
          {scenarios.length === 0 ? (
            <span className="text-xs text-muted-foreground">暂无标签（终端将归类到「其他」或按默认展示）</span>
          ) : (
            scenarios.map(tag => (
              <Badge key={tag} variant="default" className="gap-1 pr-1">
                <span>{tag}</span>
                <button
                  type="button"
                  aria-label={`移除标签 ${tag}`}
                  className="rounded-full p-0.5 hover:bg-black/15"
                  onClick={() => toggleTag(tag)}
                >
                  <X className="size-3" />
                </button>
              </Badge>
            ))
          )}
        </div>

        {/* AI 建议结果（仅从标准分类挑选，不自动覆盖） */}
        {suggestedTags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-dashed border-primary/40 bg-[var(--info-bg)]/50 px-2.5 py-2 text-xs">
            <span className="flex items-center gap-1 font-medium text-foreground">
              <Sparkles className="size-3.5 text-primary" />
              AI 建议（严格来自标准分类，点击采纳）：
            </span>
            {suggestedTags.map(tag => {
              const selected = scenarios.includes(tag)
              return (
                <button
                  key={tag}
                  type="button"
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs transition-colors",
                    selected
                      ? "border-primary bg-primary/15 text-primary font-medium"
                      : "border-border bg-card text-foreground hover:bg-accent",
                  )}
                  onClick={() => toggleTag(tag)}
                >
                  {selected ? "✓ " : "+ "}
                  {tag}
                </button>
              )
            })}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="ml-auto h-6 px-2 text-xs"
              onClick={() => {
                setScenarios(prev => [...new Set([...prev, ...suggestedTags])])
              }}
            >
              全部追加
            </Button>
          </div>
        )}

        {/* 标准预设与自定义输入 */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">标准预设：</span>
          {scenarioPresets.map(preset => {
            const active = scenarios.includes(preset)
            return (
              <button
                key={preset}
                type="button"
                className={cn(
                  "rounded-md border px-2 py-0.5 text-xs transition-colors",
                  active
                    ? "border-primary/50 bg-primary/10 text-primary font-medium"
                    : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                onClick={() => toggleTag(preset)}
              >
                {active ? "✓ " : "+ "}
                {preset}
              </button>
            )
          })}
        </div>

        <div className="flex max-w-sm items-center gap-2">
          <Input
            value={customTag}
            onChange={event => setCustomTag(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter") {
                event.preventDefault()
                addCustomTag()
              }
            }}
            placeholder="输入自定义场景标签后回车…"
            className="h-8 text-xs"
          />
          <Button type="button" size="sm" variant="outline" className="h-8 shrink-0" onClick={addCustomTag}>
            <Plus className="size-3.5" />
            添加
          </Button>
        </div>
      </div>

      {/* 去使用开关与提示词 */}
      <div className="space-y-3 border-t border-border pt-3.5">
        <div className="flex items-center justify-between gap-3">
          <div>
            <Label htmlFor={`trial-switch-${capabilityId}`} className="text-xs font-medium">
              允许终端点击「去使用」
            </Label>
            <p className="text-[11px] text-muted-foreground">
              关闭后，终端详情页将隐藏「去使用」按钮（适用于纯基础依赖或暂不直接对话调用的能力）。
            </p>
          </div>
          <Switch
            id={`trial-switch-${capabilityId}`}
            checked={trialEnabled}
            onCheckedChange={setTrialEnabled}
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor={`trial-prompt-${capabilityId}`} className="text-xs font-medium">
              「去使用」业务试用提示词
            </Label>
            <div className="flex flex-wrap items-center gap-2">
              {packageTrialPrompt && trialPrompt.trim() !== packageTrialPrompt && (
                <button
                  type="button"
                  className="text-[11px] text-primary hover:underline"
                  onClick={() => setTrialPrompt(packageTrialPrompt)}
                >
                  填入能力包默认提示词
                </button>
              )}
              {llmEnabled ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-xs"
                  disabled={suggestingTrial}
                  onClick={() => void handleSuggestTrial()}
                >
                  <Sparkles className="size-3.5" />
                  {suggestingTrial ? "正在生成…" : "AI 建议提示词"}
                </Button>
              ) : onGoSettings ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11px] text-muted-foreground"
                  onClick={onGoSettings}
                >
                  <Sparkles className="size-3" />
                  在系统设置中开启 AI 建议
                </Button>
              ) : null}
            </div>
          </div>

          {suggestedTrial && (
            <div className="space-y-2 rounded-lg border border-dashed border-primary/40 bg-[var(--info-bg)]/50 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1 font-medium text-foreground">
                  <Sparkles className="size-3.5 text-primary" />
                  AI 建议的业务试用提示词（未自动覆盖）：
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className="h-6 px-2 text-xs"
                    onClick={() => {
                      setTrialPrompt(suggestedTrial)
                      if (!trialEnabled) setTrialEnabled(true)
                      setSuggestedTrial("")
                    }}
                  >
                    采纳此建议
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-xs"
                    onClick={() => setSuggestedTrial("")}
                  >
                    忽略
                  </Button>
                </div>
              </div>
              <p className="whitespace-pre-wrap leading-5 text-muted-foreground">{suggestedTrial}</p>
            </div>
          )}

          <textarea
            id={`trial-prompt-${capabilityId}`}
            rows={compact ? 3 : 4}
            value={trialPrompt}
            onChange={event => setTrialPrompt(event.target.value)}
            placeholder="填写用户点击「去使用」后自动填入 DSH 对话框的业务引导提示词…"
            className="flex w-full rounded-lg border border-input bg-background px-3 py-2 text-xs leading-5 text-foreground shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {dirty && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              setScenarios(effectiveScenarios)
              setTrialEnabled(effectiveTrialEnabled)
              setTrialPrompt(effectiveTrialPrompt)
            }}
          >
            放弃修改
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          disabled={saving || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? "保存中…" : isPublished ? "保存并即时生效" : "保存配置"}
        </Button>
      </div>
    </div>
  )
}
