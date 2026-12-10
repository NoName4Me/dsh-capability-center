import { useEffect, useState } from "react"
import { THEME_KEY } from "../types"

export function useAdminTheme() {
  const [preference, setPreference] = useState<"system" | "light" | "dark">(() => {
    const queryTheme = new URLSearchParams(window.location.search).get("theme")
    if (queryTheme === "dark" || queryTheme === "light") return queryTheme
    try {
      const saved = localStorage.getItem(THEME_KEY)
      if (saved === "dark" || saved === "light") return saved
    } catch {
      // Ignore storage failure.
    }
    return "system"
  })
  const [resolved, setResolved] = useState<"light" | "dark">("light")

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: dark)")
    const apply = () => {
      const next: "light" | "dark" = preference === "system"
        ? (media?.matches ? "dark" : "light")
        : preference
      document.documentElement.dataset.theme = next
      document.documentElement.style.colorScheme = next
      setResolved(next)
    }
    apply()
    media?.addEventListener?.("change", apply)
    return () => media?.removeEventListener?.("change", apply)
  }, [preference])

  function toggleTheme() {
    const next = resolved === "dark" ? "light" : "dark"
    setPreference(next)
    try {
      localStorage.setItem(THEME_KEY, next)
    } catch {
      // Ignore storage failure.
    }
  }

  return { theme: resolved, toggleTheme }
}
