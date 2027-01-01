/**
 * Shared affordance classes: every control shows its role through its shape.
 * Combine with `cn()` and add layout classes (width, margin) at the call site.
 */

export const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40'

/** Keep page content at a comfortable reading width. */
export const pageFrame = 'mx-auto flex w-full max-w-4xl flex-col gap-block px-4 py-section max-sm:py-block'

/** Give each page a consistent heading hierarchy. */
export const pageTitle = 'font-serif text-2xl font-medium text-foreground'

/** Separate related rows without framing each item. */
export const rowList = 'divide-y divide-border'

/** Standalone action button: outlined surface, optional leading icon. */
export const controlButton = `inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-card px-2.5 text-sm font-medium text-foreground/85 ring-1 ring-inset ring-foreground/15 transition-colors hover:bg-foreground/[0.06] hover:text-foreground hover:ring-foreground/25 disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 ${focusRing}`

/** Keep secondary text actions visually subordinate to the primary action. */
export const controlQuietButton = `inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 text-sm text-foreground/70 transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 ${focusRing}`

/** Standalone icon-only button: same surface as `controlButton`, square. */
export const controlIconButton = `inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-card text-foreground/80 ring-1 ring-inset ring-foreground/15 transition-colors hover:bg-foreground/[0.06] hover:text-foreground hover:ring-foreground/25 disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 ${focusRing}`

/** Pill switch: black when on, quiet track when off; the knob stays a card surface. */
export const controlSwitch = `relative m-0 inline-block h-5 w-9 shrink-0 cursor-pointer appearance-none rounded-full bg-foreground/20 transition-colors before:absolute before:left-0.5 before:top-0.5 before:size-4 before:rounded-full before:bg-card before:shadow-[0_1px_2px_rgb(0_0_0/0.2)] before:transition-[transform,background-color] before:content-[''] checked:bg-foreground checked:before:translate-x-4 checked:before:bg-background disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`

/** Primary action: filled with the foreground color. */
export const controlPrimaryButton = `inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-foreground px-3 text-sm font-medium text-background transition-[filter] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 ${focusRing}`

/** Destructive action: filled with the destructive color. */
export const controlDangerButton = `inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-destructive px-3 text-sm font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 ${focusRing}`

/**
 * Button inside a band that already reads as a toolbar, tab bar or menu
 * (distinct background or enclosing ring). Also keeps inline icon actions
 * in list rows visually quiet. Pressed/selected state via
 * `aria-pressed`, `aria-selected` or `data-active`.
 */
export const controlBandButton = `inline-flex size-8 shrink-0 items-center justify-center rounded-md text-foreground/70 transition-colors hover:bg-foreground/10 hover:text-foreground aria-pressed:bg-foreground/15 aria-pressed:text-foreground aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-foreground/20 aria-selected:bg-foreground/15 aria-selected:text-foreground data-[active=true]:bg-foreground/15 data-[active=true]:text-foreground disabled:pointer-events-none disabled:opacity-30 [&_svg]:size-4 ${focusRing}`

/** Small secondary trigger such as a scope or filter selector. */
export const controlChip = `inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-foreground/[0.06] px-2 text-xs text-foreground/80 ring-1 ring-inset ring-foreground/10 transition-colors hover:bg-foreground/10 hover:text-foreground aria-expanded:bg-foreground/10 ${focusRing}`

/** Text field applied directly to `<input>`, `<textarea>` or `<select>`. */
export const controlField =
  'w-full min-w-0 rounded-md bg-card px-3 text-sm text-foreground ring-1 ring-inset ring-foreground/20 outline-none transition-shadow placeholder:text-muted-foreground hover:ring-foreground/30 focus:ring-2 focus:ring-foreground/40 disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:ring-2 aria-[invalid=true]:ring-destructive/50'

/** Field shell wrapping an icon, a bare `<input>` and inline buttons. */
export const controlFieldShell =
  'flex min-w-0 items-center gap-2 rounded-md bg-card ring-1 ring-inset ring-foreground/20 transition-shadow hover:ring-foreground/30 focus-within:ring-2 focus-within:ring-foreground/40'

/** Bare `<input>` / `<textarea>` placed inside `controlFieldShell`. */
export const controlFieldInner =
  'h-full w-full min-w-0 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground'

/** Panel title row: same height and surface for every panel and reading toolbar. */
export const panelBand = 'flex h-11 shrink-0 items-center gap-1 border-b border-border bg-card px-3'

/** Fixed action row at the bottom of a side panel. */
export const panelFooter = 'flex h-12 shrink-0 items-center gap-1 border-t border-border bg-card px-2'

/** Compact control inside a composer's bottom row. */
export const composerToolButton = `inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md px-2 text-xs font-medium text-foreground/70 transition-colors hover:bg-foreground/[0.06] hover:text-foreground aria-expanded:bg-foreground/[0.06] aria-pressed:bg-foreground/10 aria-pressed:text-foreground disabled:pointer-events-none disabled:opacity-40 [@media(pointer:coarse)]:h-10 [&_svg]:size-3.5 [&_svg]:shrink-0 ${focusRing}`

/** Track holding segmented tabs or a mode toggle. */
export const controlSegmentTrack = 'flex items-center gap-0.5 rounded-md bg-foreground/[0.06] p-0.5'

/**
 * Segment inside `controlSegmentTrack`; selected via `aria-pressed`, `aria-selected`,
 * `aria-current="page"` or `data-active`.
 */
export const controlSegmentButton = `flex h-8 items-center justify-center gap-1.5 rounded-sm px-2.5 text-xs font-medium text-foreground/70 transition-colors hover:bg-foreground/[0.06] hover:text-foreground
  aria-pressed:bg-card aria-pressed:text-foreground aria-selected:bg-card aria-selected:text-foreground
  aria-[current=page]:bg-card aria-[current=page]:text-foreground data-[active=true]:bg-card data-[active=true]:text-foreground
  [&:is([aria-pressed=true],[aria-selected=true],[aria-current=page],[data-active=true]):not(:focus-visible)]:ring-1
  [&:is([aria-pressed=true],[aria-selected=true],[aria-current=page],[data-active=true]):not(:focus-visible)]:ring-inset
  [&:is([aria-pressed=true],[aria-selected=true],[aria-current=page],[data-active=true]):not(:focus-visible)]:ring-foreground/15
  disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4 ${focusRing}`
