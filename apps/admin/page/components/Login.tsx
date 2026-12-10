import { useState } from "react"
import { Eye, EyeOff, Moon, Package, Sun } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "../../../web/components/ui/alert"
import { Button } from "../../../web/components/ui/button"
import { Input } from "../../../web/components/ui/input"
import { Label } from "../../../web/components/ui/label"

export function Login({
  onLogin,
  theme,
  onToggleTheme,
}: {
  onLogin: (token: string) => Promise<void>
  theme: "light" | "dark"
  onToggleTheme: () => void
}) {
  const [token, setToken] = useState("")
  const [showToken, setShowToken] = useState(false)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const candidate = token.trim()
    if (candidate.length < 24) {
      setError("管理员令牌至少需要 24 个字符。")
      return
    }
    setBusy(true)
    setError("")
    try {
      await onLogin(candidate)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="relative grid min-h-screen place-items-center bg-background px-4 py-10">
      <div className="absolute right-4 top-4">
        <Button
          type="button"
          variant="outline"
          size="icon"
          onClick={onToggleTheme}
          aria-label={theme === "dark" ? "切换为浅色模式" : "切换为深色模式"}
          title={theme === "dark" ? "切换为浅色模式" : "切换为深色模式"}
        >
          {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
        </Button>
      </div>
      <div className="w-full max-w-[392px]">
        <div className="mb-6 flex items-center gap-3">
          <span className="grid size-10 place-items-center rounded-xl border border-border bg-card text-foreground">
            <Package className="size-5" />
          </span>
          <div>
            <div className="text-[15px] font-semibold tracking-[-0.01em]">能力中心管理台</div>
            <div className="text-xs text-muted-foreground">内网离线制品校验、发布与目录管理</div>
          </div>
        </div>
        <section className="dsh-surface p-6">
          <div className="mb-5">
            <h1 className="text-lg font-semibold">管理员登录</h1>
            <p className="mt-1 text-sm text-muted-foreground">输入服务端配置的管理员令牌（如启动日志或 data/token.txt）。</p>
          </div>
          <form className="space-y-4" onSubmit={submit}>
            <div className="space-y-2">
              <Label htmlFor="admin-token">管理员令牌</Label>
              <div className="relative">
                <Input
                  id="admin-token"
                  type={showToken ? "text" : "password"}
                  className="dsh-code pr-10"
                  autoComplete="current-password"
                  autoFocus
                  value={token}
                  onChange={event => setToken(event.target.value)}
                />
                <button
                  type="button"
                  onClick={() => setShowToken(previous => !previous)}
                  aria-label={showToken ? "隐藏令牌" : "显示令牌"}
                  title={showToken ? "隐藏令牌" : "显示令牌"}
                  className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {showToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
            </div>
            {error && (
              <Alert variant="destructive">
                <AlertTitle>无法登录</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Button className="w-full" disabled={busy}>
              {busy ? "正在验证…" : "登录"}
            </Button>
            <p className="text-xs leading-5 text-muted-foreground">
              令牌仅保存在当前浏览器标签页的会话存储（sessionStorage）中，关闭标签页自动清除。
            </p>
          </form>
        </section>
      </div>
    </main>
  )
}
