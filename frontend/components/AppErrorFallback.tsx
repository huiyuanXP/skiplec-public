import { cn } from '@/lib/utils'
import { controlButton } from '@/components/ui/controls'

export function AppErrorFallback() {
  return (
    <div className="min-h-screen bg-background flex items-center justify-center">
      <div className="text-center max-w-md px-6">
        <div className="size-10 rounded-md bg-foreground flex items-center justify-center mx-auto">
          <span className="font-serif text-sm font-medium text-background">sl</span>
        </div>
        <p className="mt-4 text-muted-foreground">Something went wrong. Please refresh the page.</p>
        <button type="button" onClick={() => window.location.reload()} className={cn(controlButton, 'mt-4')}>
          Refresh
        </button>
      </div>
    </div>
  )
}
