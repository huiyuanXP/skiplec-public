import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ChevronDown, RefreshCw } from 'lucide-react'
import { explainError } from '@/lib/providerErrors'
import { controlButton, controlField, controlIconButton, pageTitle } from '../../components/ui/controls'
import { EmptyState } from '../../components/ui/EmptyState'
import { Tooltip } from '../../components/ui/Tooltip'
import { cn } from '../../lib/utils'
import { AdminSummary, type WorkflowStatusFilter } from './AdminSummary'
import { AdminUsage } from './AdminUsage'
import { AdminUsers } from './AdminUsers'
import { AdminWorkflows } from './AdminWorkflows'
import { useAdminOverview } from './useAdminNotes'
import { useAdminUserDetail, useAdminUsers } from './useAdminUserDetail'

// All in-use UTC offsets in minutes, including half/quarter-hour zones.
const UTC_OFFSET_MINUTES = [
  -720, -660, -600, -570, -540, -480, -420, -360, -300, -270, -240, -210, -180, -150, -120, -60, 0, 60, 120, 180, 210,
  240, 270, 300, 330, 345, 360, 390, 420, 480, 510, 525, 540, 570, 600, 630, 660, 720, 765, 780, 840,
]

function formatUtcOffset(minutes: number): string {
  const sign = minutes >= 0 ? '+' : '-'
  const abs = Math.abs(minutes)
  const h = Math.floor(abs / 60)
  const m = abs % 60
  return m === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${String(m).padStart(2, '0')}`
}

function UtcOffsetSelect({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)

  function close() {
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    <div
      className="relative"
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') close()
      }}
    >
      {open && <div role="presentation" className="fixed inset-0 z-10" onClick={() => setOpen(false)} />}
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-label={`${t('UTC offset')} ${formatUtcOffset(value)}`}
        onClick={() => setOpen((current) => !current)}
        className={controlButton}
      >
        {formatUtcOffset(value)}
        <ChevronDown aria-hidden="true" />
      </button>
      {open && (
        <ul className="absolute left-0 z-20 mt-1 max-h-52 w-28 overflow-y-auto rounded-lg bg-popover py-1 shadow-lg ring-1 ring-border">
          {UTC_OFFSET_MINUTES.map((option) => (
            <li key={option}>
              <button
                type="button"
                aria-current={option === value ? 'true' : undefined}
                onClick={() => {
                  onChange(option)
                  close()
                }}
                className="block w-full px-3 py-1.5 text-left text-sm text-muted-foreground hover:bg-foreground/[0.06] aria-[current=true]:bg-foreground/[0.06] aria-[current=true]:text-foreground"
              >
                {formatUtcOffset(option)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function AdminDashboard() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const admin = useAdminOverview()
  const userDirectory = useAdminUsers(50)
  const userDetail = useAdminUserDetail(() => {
    void userDirectory.refreshUsers()
  })
  const selectedAdminUser = userDetail.selectedUser
  const selectAdminUser = userDetail.selectUser
  const [query, setQuery] = useState('')
  const [userQuery, setUserQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<WorkflowStatusFilter>('all')
  const [hasInitializedUserSelection, setHasInitializedUserSelection] = useState(false)

  // The time range stays a draft until "Query" applies it.
  const [draftStart, setDraftStart] = useState(admin.rangeParams.start)
  const [draftEnd, setDraftEnd] = useState(admin.rangeParams.end)
  const [draftUtcOffset, setDraftUtcOffset] = useState(admin.rangeParams.utcOffset)
  const draftApplied =
    draftStart === admin.rangeParams.start &&
    draftEnd === admin.rangeParams.end &&
    draftUtcOffset === admin.rangeParams.utcOffset

  // A refresh keeps the previous overview on screen, so only the first load is blank.
  const firstLoad = admin.loading && !admin.overview

  const needle = query.trim().toLowerCase()
  const filteredWorkflows = admin.workflows.filter(
    (workflow) =>
      (statusFilter === 'all' || workflow.status === statusFilter) &&
      (!needle ||
        [workflow.username, workflow.short_id, workflow.title, ...workflow.note_files].some((value) =>
          value.toLowerCase().includes(needle),
        )),
  )

  useEffect(() => {
    if (!hasInitializedUserSelection && !selectedAdminUser && userDirectory.users.length > 0) {
      selectAdminUser(userDirectory.users[0])
      setHasInitializedUserSelection(true)
    }
  }, [hasInitializedUserSelection, selectedAdminUser, selectAdminUser, userDirectory.users])

  function handleRefresh() {
    void admin.refreshOverview()
    void userDirectory.refreshUsers()
    if (selectedAdminUser) {
      selectAdminUser(selectedAdminUser)
    }
  }

  function handleSelectActiveUser(username: string) {
    setQuery(username)
    setUserQuery(username)
    const matchingUser = userDirectory.users.find((user) => user.username === username)
    if (matchingUser) {
      selectAdminUser(matchingUser)
    }
  }

  function renderOverview() {
    if (admin.error) {
      return (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          <p className="font-medium">{t('Failed to load overview')}</p>
          <p>{explainError(admin.error, t)}</p>
          <button type="button" onClick={handleRefresh} className={controlButton}>
            {t('Retry')}
          </button>
        </div>
      )
    }
    const noTasks = (
      <EmptyState title={t('No notes generated in this period')}>
        {t('Pick another time range and query again.')}
      </EmptyState>
    )
    if (!admin.summary) return noTasks
    // Spend is counted by charge time, so it can fall in a period that has no new tasks.
    const hasUsage =
      admin.summary.total_token_spend !== 0 || admin.tokenBreakdown.length > 0 || admin.modelBreakdown.length > 0
    if (!admin.workflows.length && !hasUsage) return noTasks
    return (
      <>
        <AdminSummary summary={admin.summary} statusFilter={statusFilter} onStatusFilterChange={setStatusFilter} />
        {admin.workflows.length ? (
          <AdminWorkflows
            workflows={filteredWorkflows}
            query={query}
            onQueryChange={setQuery}
            onClearFilters={() => {
              setQuery('')
              setStatusFilter('all')
            }}
            selectedWorkflow={admin.selectedWorkflow}
            onSelectWorkflow={admin.selectWorkflow}
            noteContent={admin.noteContent}
            loadingContent={admin.loadingContent}
            materials={admin.materials}
            loadingMaterials={admin.loadingMaterials}
          />
        ) : (
          noTasks
        )}
        <AdminUsage
          stages={admin.tokenBreakdown}
          models={admin.modelBreakdown}
          activeUsers={admin.activeUsers}
          onSelectUser={handleSelectActiveUser}
        />
      </>
    )
  }

  const dateField = cn(controlField, 'h-8 w-auto')

  return (
    <div className="min-h-full bg-background text-foreground">
      <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-section px-4 py-block">
        <header className="flex flex-wrap items-center gap-row">
          <Tooltip>
            <button type="button" onClick={() => navigate('/html-notes')} className={controlIconButton} aria-label={t('Back')}>
              <ArrowLeft aria-hidden="true" />
            </button>
          </Tooltip>
          <h1 className={pageTitle}>{t('Note generation')}</h1>
          <Tooltip>
            <button type="button" onClick={handleRefresh} className={controlIconButton} aria-label={t('Refresh')}>
              <RefreshCw aria-hidden="true" />
            </button>
          </Tooltip>

          {!firstLoad && (
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <input
                type="datetime-local"
                aria-label={t('Start time')}
                value={draftStart}
                onChange={(event) => setDraftStart(event.target.value)}
                className={dateField}
              />
              <span aria-hidden="true" className="text-muted-foreground max-sm:hidden">
                –
              </span>
              <input
                type="datetime-local"
                aria-label={t('End time')}
                value={draftEnd}
                onChange={(event) => setDraftEnd(event.target.value)}
                className={dateField}
              />
              <UtcOffsetSelect value={draftUtcOffset} onChange={setDraftUtcOffset} />
              <button
                type="button"
                onClick={() => admin.applyDateRange(draftStart, draftEnd, draftUtcOffset)}
                disabled={draftApplied || admin.loading}
                className={controlButton}
              >
                {t('Query')}
              </button>
            </div>
          )}
        </header>

        {firstLoad ? (
          <p className="text-sm text-muted-foreground">{t('Loading data…')}</p>
        ) : (
          <>
            {renderOverview()}
            <AdminUsers directory={userDirectory} detail={userDetail} query={userQuery} onQueryChange={setUserQuery} />
          </>
        )}
      </div>
    </div>
  )
}
