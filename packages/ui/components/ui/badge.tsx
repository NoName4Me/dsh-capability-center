import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "../../lib/utils"

const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium leading-4 whitespace-nowrap select-none",
  {
    variants: {
      variant: {
        default: "border-[var(--info-border)] bg-[var(--info-bg)] text-primary",
        info: "border-[var(--info-border)] bg-[var(--info-bg)] text-primary",
        new: "border-[var(--new-border)] bg-[var(--new-bg)] text-[var(--new-fg)]",
        secondary: "border-border bg-secondary text-secondary-foreground",
        destructive: "border-[var(--destructive-border)] bg-[var(--destructive-bg)] text-destructive",
        outline: "border-border bg-transparent text-muted-foreground",
        success: "border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success)]",
        warning: "border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning)]",
      },
    },
    defaultVariants: { variant: "default" },
  },
)

function Badge({
  className,
  variant,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />
}

export { Badge, badgeVariants }
