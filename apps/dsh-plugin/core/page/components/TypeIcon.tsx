import { Blocks, Layers, Plug, Sparkles, Terminal } from "lucide-react"
import type { Capability } from "../types"

export function TypeIcon({ item, className }: { item: Pick<Capability, "type" | "category">; className?: string }) {
  if (item.category === "mcp") return <Plug className={className} />
  if (item.type === "skill") return <Sparkles className={className} />
  if (item.type === "composite") return <Layers className={className} />
  if (item.type === "python") return <Terminal className={className} />
  return <Blocks className={className} />
}
