import { useEffect, useState } from "react"

export function useHostTheme() {
  const [theme, setTheme] = useState<"light" | "dark">("light")

  useEffect(() => {
    const hostTokens = [
      "--dsw-alias-bg-base",
      "--dsw-alias-bg-layer-1",
      "--dsw-alias-bg-layer-2",
      "--dsw-alias-interactive-bg-hover",
      "--dsw-alias-label-primary",
      "--dsw-alias-label-secondary",
      "--dsw-alias-label-tertiary",
      "--dsw-alias-border-l1",
      "--dsw-alias-border-l2",
    ]
    const media = window.matchMedia?.("(prefers-color-scheme: dark)")
    let observer: MutationObserver | undefined

    function sync() {
      const urlTheme = new URLSearchParams(window.location.search).get("theme")
      let scheme: "light" | "dark" = urlTheme === "dark"
        ? "dark"
        : urlTheme === "light"
          ? "light"
          : media?.matches
            ? "dark"
            : "light"
      let source: HTMLElement | null = null
      let hostDocument: Document | null = null
      try {
        if (window.parent !== window && urlTheme !== "dark" && urlTheme !== "light") {
          hostDocument = window.parent.document
          const root = hostDocument.documentElement
          source = hostDocument.body ?? root
          const sourceScheme = root.dataset.dsThemeSource
          const rootTheme = root.dataset.theme
          if (hostDocument.body?.hasAttribute("data-ds-dark-theme")) scheme = "dark"
          else if (sourceScheme === "dark" || sourceScheme === "light") scheme = sourceScheme
          else if (rootTheme === "dark" || rootTheme === "light") scheme = rootTheme
          else if (window.parent.getComputedStyle(root).colorScheme.includes("dark")) scheme = "dark"
          else if (hostDocument.body) scheme = "light"
        }
      } catch {
        source = null
      }
      document.documentElement.dataset.theme = scheme
      document.documentElement.style.colorScheme = scheme
      setTheme(scheme)
      if (source && hostDocument) {
        const styles = window.parent.getComputedStyle(source)
        for (const token of hostTokens) {
          const value = styles.getPropertyValue(token).trim()
          if (value) document.documentElement.style.setProperty(token, value)
          else document.documentElement.style.removeProperty(token)
        }
      }
    }

    sync()
    media?.addEventListener?.("change", sync)
    if (window.parent !== window) {
      try {
        observer = new MutationObserver(sync)
        observer.observe(window.parent.document.documentElement, {
          attributes: true,
          attributeFilter: ["class", "style", "data-ds-theme-source", "data-theme"],
        })
        if (window.parent.document.body) {
          observer.observe(window.parent.document.body, {
            attributes: true,
            attributeFilter: ["class", "style", "data-ds-dark-theme"],
          })
        }
      } catch {
        observer = undefined
      }
    }
    return () => {
      media?.removeEventListener?.("change", sync)
      observer?.disconnect()
    }
  }, [])

  return theme
}
