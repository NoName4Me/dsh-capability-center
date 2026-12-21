import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "../../lib/utils"

const alertVariants = cva(
  "relative grid w-full grid-cols-[0_1fr] items-start gap-y-1 rounded-lg border px-4 py-3 text-sm",
  {
    variants: {
      variant: {
        default: "bg-card text-foreground",
        warning: "border-[var(--warning-border)] bg-[var(--warning-bg)] text-foreground [&>[data-slot=alert-title]]:text-[var(--warning)]",
        destructive: "border-[var(--destructive-border)] bg-[var(--destructive-bg)] text-destructive",
        info: "border-[var(--info-border)] bg-[var(--info-bg)] text-foreground",
      },
    },
    defaultVariants: { variant: "default" },
  },
)

function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  return <div role="alert" className={cn(alertVariants({ variant }), className)} {...props} />
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="alert-title" className={cn("col-start-2 min-h-4 font-medium", className)} {...props} />
}

function AlertDescription({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("col-start-2 grid justify-items-start gap-1 text-sm text-muted-foreground", className)} {...props} />
}

export { Alert, AlertTitle, AlertDescription }
