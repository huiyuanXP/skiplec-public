import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

const cardVariants = cva('text-card-foreground rounded-lg', {
  variants: {
    variant: {
      default: 'bg-card ring-1 ring-border',
      soft: 'bg-muted ring-1 ring-border',
      mixed: 'bg-muted border border-border',
      outline: 'bg-card ring-1 ring-border',
    },
  },
  defaultVariants: {
    variant: 'default',
  },
})

interface CardProps extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof cardVariants> {}

const Card = React.forwardRef<HTMLDivElement, CardProps>(({ className, variant, ...props }, ref) => (
  <div ref={ref} className={cn(cardVariants({ variant, className }))} {...props} />
))
Card.displayName = 'Card'

export { Card }
