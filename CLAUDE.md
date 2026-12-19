T3 stack app (Next.js, tRPC, Drizzle ORM, NextAuth) + a Python API sidecar + cron Python scripts.

## Code Style

- No AI-isms (filler, hedging, "as an AI") and no em dashes (use comma/colon/period) in code, comments, commits, docs.
- Prefer simple, readable code over clever/terse one-liners. DRY.
- Code comments explain the current state of the code, not what changed or why it used to be different. A reader without the diff should get full value from the comment.
- Use our named color tokens, never raw Tailwind palette colors (`bg-red-500`, `text-amber-600`, etc.). The tokens are defined in `src/styles/globals.css`: semantic (`success`, `warning`, `error`, `primary`, `destructive`, `muted`, `accent`, `border`, `card`, `popover`, each with a `-foreground` where it applies) and brand (`brand-green`, `brand-teal`, `brand-tan`, `brand-cream`). Semantic tokens have Tailwind utilities (`bg-success`, `border-warning/40`); the brand tokens beyond `brand-green` (which is `primary`) are CSS vars only, reach them with `var(--brand-teal)`. If nothing fits, add a token to `globals.css` rather than hardcoding a palette color.

## Changelog

When making significant, user-facing changes, add an entry to `src/content/docs/changelog/index.mdx`. Use today's date, group bullets under `**New**`/`**Improved**`/`**Fixed**` in that order, and validate with `pnpm exec tsx scripts/ci/validate-changelog.ts`. Write bullets in plain, user-friendly language describing what changed for the user, not implementation details (e.g. "Insurance review now shows the waiting badge even when you can't act on it," not "gated waiting badge render behind canUse flag").

## Docs

When a change alters behavior an existing docs page under `src/content/docs/` describes (a renamed label, a changed rule, a removed or added step, a workflow that now works differently), update that page in the same change. Grep the docs for the feature name or UI label to find affected pages. Docs are written for non-technical staff: describe what the user sees and does, not the implementation. Validate with `mise run check:docs`.

Category folders can nest one or more levels; each folder (including subfolders) can carry a `_category.json` (`title`, `position`). Moving a page changes its URL, so update every `/docs/...` cross-link that points at it (the validator fails the build on a dead one).

## Docs

Docs live in `src/content/docs/` as Markdown/MDX and are read by practice staff, not engineers: use plain language and skip implementation detail (schema, cron cadences, function names). Do not hard-wrap prose: one line per paragraph and per list item.

## Commands

- `mise run check` type-checks and lints everything (TS + Python); use `check:pnpm`/`check:ruff` to run just one side. Don't call `tsc`/`ruff` directly.
- Trust ruff over your own syntax assumptions.
- `mise run check` also runs knip (unused TS files, exports, and dependencies; config in `knip.json`) and deptry (Python dependencies). Both are advisory: they print findings and never fail the check or CI. Treat a new finding in code you wrote as worth fixing, and don't chase old ones as part of unrelated changes.
- Never run `pnpm db:*` or DB migrations, leave to the user.
- The Python sidecar is laid out by role under `python/`: `api/` (FastAPI app and routers; served as `api.app:app`), `cron/` (scheduled jobs), `tools/` and `oneoff/` (manual scripts), `utils/` (shared logic), `common/` (code shared with `questionnaires`). `failover_notify.py` stays at the top because the host failover scripts call it by name. Run any script as a module from `python/`, not by file path, so `utils` imports resolve: `uv run python -m cron.main`, `uv run python -m oneoff.migrate_drive`.

## Local Development

Every page requires a logged-in NextAuth session and a database, so the normal dev server can't be used by Claude. To see a UI change, use the UI preview instead: it runs a second dev server with no database or Google login, and a script screenshots a page with a fake all-permissions session and canned tRPC data.

1. Start the server in the background: `mise run ui-preview` (port 3100, build output in `.next-preview`, runs beside the normal dev server on 3000).
2. Screenshot a page: `pnpm exec tsx scripts/ui-preview/shot.ts /path --phone` (or `--desktop`; options `--dark`, `--full`, `--click "text"`, `--click-selector "css"`, `--wait ms`, `--out file`). Use the scratchpad for `--out`, then Read the PNG.
3. The script prints `missing fixtures` for each tRPC procedure with no canned data. Add them to `scripts/ui-preview/fixtures.ts` (a list is `[]`; each fixture is typed against the real router output, so `pnpm check` runs `tsc -p tsconfig.ui-preview.json` and fails when a router shape drifts). Pages with no fixtures show empty states, not real data. `pnpm exec tsx scripts/ui-preview/coverage.ts` lists every query the UI calls that still has no fixture.

The preview only fakes data, so it proves layout and styling, not behavior against the real server. Still run `mise run check`, and say which pages were screenshotted.

## Tests

When changing a function's signature, return shape, or behavior, grep its test files for every call site and check whether existing tests still hold, not just whether they still pass. If a change will break a test, say so and either update the test yourself or flag it with the specific test name and why, don't leave it for CI to discover. Don't delete or weaken a test to make it pass; fix the test's expectations to match the new intended behavior, or fix the code if the test caught a real regression.

This applies to the Python suite (`uv run pytest` under `python/`) and any TS unit/integration tests; it does not mean standing up live browser or end-to-end tests, which this project doesn't run (see Local Development above). Also run `mise run check:ruff` (or full `mise run check`) after editing Python, ahead of pytest: a ruff failure (unused import, bad type annotation) is often the faster signal, and trust its output over your own assumptions about Python syntax validity.

## Home Page Widgets

The home page (`src/app/_components/home/HomePageContent.tsx`) renders a user-configurable grid of widgets. Widget ids are plain strings, not a type union. To add a widget:

1. Add an entry to `HOME_WIDGET_DEFS` in `src/lib/layout/home-widgets.ts` (`id`, `label`, `permission`, `category`, `sizing`). Optionally add a default `{ cols, rows }` to `DEFAULT_WIDGET_CONFIG`.
2. Build the component (no props, fetches its own data via tRPC) in `src/app/_components/home/`. For compact list/table widgets with day-navigation, reuse `WidgetShell`, `DayNav`, `useSelectedDate`, `todayStr` exported from `DayAheadWidgets.tsx`.
3. Add a dispatch branch in `HomePageContent.tsx`'s `w.id === "..."` chain.

The widget picker (`HomeCustomizer.tsx`) and grid sizing (`GridWidgetCell.tsx`) are fully data-driven off `HOME_WIDGET_DEFS`, no changes needed there. Storage (`users.preferences.homeWidgets`, `getHomeWidgets`/`updateHomeWidgets` in `src/server/api/routers/admin/users.ts`) accepts any string id already.

## Path Aliases

`~/` → `src/`, `@components/` → `src/app/_components/`, `@ui/` → `src/app/_components/ui/`

Parent-relative imports (`../`) are banned by a Biome rule, including in `scripts/`. Use an alias; same-directory `./` imports are fine.

## Restrictions

- Never read gitignored files (grep/cat/etc. included).
- Never query or output sensitive data (PII, credentials, patient records), even for debugging.

## Data Layer

MySQL (Docker). Tables use `emr_` prefix (`mysqlTableCreator` in `src/server/db/schema.ts`). Types inferred via Drizzle: `typeof tableName.$inferSelect`.

### Date-only columns

Columns defined with `d.date({ mode: "string" })` (e.g. `dob`, `precertExpires`, `policyStartDate`, `failedDate`) are calendar dates with no time component, typed as plain `"YYYY-MM-DD"` strings, not `Date` objects. Never wrap them in `new Date(...)`, `toLocaleDateString()`, or date-fns functions: that reintroduces a UTC-midnight round-trip and shifts the displayed day for any user west of UTC. Use the string-native helpers in `src/lib/utils.ts` instead: `parseDateOnly` (year/month/day parts), `compareDateOnly` (sort comparator), `formatShortDate`/`formatDateOnlyLong`/`formatDateOnlyMedium` (display), and `dateOnlyToLocalDate`/`localDateToDateOnly` only at the boundary with UI components that require a `Date` (date pickers, date-fns comparisons).

### True-instant (timestamp) columns and business timezone

Columns defined with `d.timestamp()` (e.g. `startTime`, `endTime`, `confirmedAt`, `sentAt`, `createdAt`) are genuine UTC instants, both in the DB and as read via `mysql2` (pool configured with `timezone: "Z"` in `src/server/db/index.ts`). The practice's timezone is `BUSINESS_TIMEZONE` in `src/lib/constants.ts` ("America/New_York"), also defined once for Python in the shared `driftwood-common` package (`python/common`), which both this repo and `questionnaires` import, and exposed to the `questionnaires` repo via the `business_timezone` field on the shared config (`py-config` API). Never hardcode a timezone string, and never treat these columns as if they were already business-local: convert explicitly.

- Display: `formatInBusinessTime(date, pattern)` (wraps `date-fns-tz`'s `formatInTimeZone`) or `formatShortInstantDate`/`getLocalDayFromUTCDate`.
- Calendar/grid math needing numeric hour/day getters: `toBusinessZonedTime(date)`, whose local getters (`.getHours()`, `.getDate()`, etc.) reflect business time regardless of the server/browser's own timezone.
- Constructing a UTC instant from business-local wall-clock input (e.g. a day-boundary query): `date-fns-tz`'s `fromZonedTime(dateString, BUSINESS_TIMEZONE)` (see `getDayAhead` in `src/server/api/routers/scheduling/appointments.ts`).

On the Python side (`driftwood_common.timezone` in `python/common`, shared with `questionnaires`), the same conventions apply via `business_to_utc`/`business_date_to_utc`/`utc_to_business`/`now_utc`/`now_business`. Each takes an optional `business_timezone` that defaults to `BUSINESS_TIMEZONE`. Code that both repos need belongs in `python/common`, not in a copy. `emr_appointment.startTime`/`endTime` are written by `python/utils/appointments.py` from TherapyAppointment CSV exports, which are naive business-local wall-clock time: always localize via `business_to_utc` before inserting, never write a naive value directly.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## User Preferences

Per-user display preferences (home widgets, header items, issue list order, client hover card fields) live in one JSON column, `users.preferences`, typed by `userPreferencesSchema` in `src/lib/preferences.ts`. To add one: add an optional key to that schema, read it with `readPreferences` and write it with `patchPreferences` (`src/server/api/preferences.ts`, which merges atomically so concurrent saves don't clobber each other), then expose it in a hook and in `src/app/_components/settings/MyPreferencesSettings.tsx`. Don't add a column per preference. App-written state (recent clients, changelog marker, saved places, pinned list, list filters) stays in its own columns.

## Large Tables

Pick the pattern by where the data lives. Never cap rows behind a "Show more" button.

- Whole list already on the client: virtualize with `@tanstack/react-virtual`. For a `<Table>`, use `useVirtualRows` and `SpacerRow` from `src/app/_components/database/shared.tsx` (see `ExternalRecordsDataView.tsx`): the table's own wrapper scrolls with a pinned header, and a row with variable height (an expanded group is a `<tbody>`) is measured via `measureElement`. List-style div rows follow `ClientsList.tsx` and `SchedulingTable.tsx`.
- List too big to load or filtered server-side: server pagination with `limit`/`offset` and a `PAGE_SIZE` (see `AuditLogTable.tsx`, `RunLogsTable.tsx`).
- For a big filtered list, drive the rows and facet counts from `useDeferredValue(filters)` so typing stays responsive.

Client name search everywhere uses `fuzzyNameRowMatches(nameSearchWords(text), name)` from `src/lib/clients/name-search.ts` (substring or one typo per word), never a bare `includes`.

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
