# Offline mode (web) — plan

Status: **Tier 0 (server + web) and Tier 3 (web PWA) are built** on branch `feat/offline-tier0-pwa`.
The Android duplicate-save fix is on bajeti6 branch `fix/transaction-create-idempotency`. Tiers 1–2 are not built. Scope: Tiers 0–2 for the **web dashboard** (`bajeti-v2`)
and the **Android app** (`bajeti6`, Kotlin/Compose). Tier 0's server work serves both.
The client work is done separately in each app: web is covered in the sections below,
Android in "Mobile (Android)". Tier 3 (web PWA) is described at the end.

## Goals

- When the database is unreachable, the dashboard keeps showing the user's last
  known data instead of an error page, and says clearly that it is stale.
- New transactions can still be recorded; they sync automatically, exactly once,
  when the database is back.
- Nothing silently lost: every queued write ends as synced or as a visible
  "needs attention" item.

## Non-goals (v1)

- Offline edits/deletes of synced transactions, and any offline change to
  accounts, categories, budgets, groups, rules or settings.
- Offline SMS inbox, assistant, voice parsing, SMS preview, attachments, charts
  "refresh" — these need the server (AI, Cloudinary, encryption key).

---

## Tier 0 — Detect and signal

### Server

1. **`lib/db.ts`: classify connection failures.**
   Add `isDbUnavailableError(e)` that returns true for:
   - `NeonDbError` with no SQLSTATE `code` and a `sourceError` (fetch failed / DNS / TLS),
   - SQLSTATE classes `08***` (connection exception), `57P01–57P03` (admin
     shutdown / cannot connect now), `53300` (too many connections),
   - `AbortError` / timeouts from the driver.
   Must **not** match constraint or syntax errors (`23***`, `42***`), which are bugs or
   bad input. Verify the exact shapes by pointing `DATABASE_URL` at a dead host and at a
   suspended Neon branch, and capture the thrown objects in a test fixture.

2. **`lib/api-response.ts`: `apiDbUnavailable()`**: returns
   `503 { error: "Bajeti can't reach its database right now.", code: "DB_UNAVAILABLE" }`
   with `Retry-After: 15` and the existing no-store headers.

3. **Routes.** There are 51 `status: 500` catch blocks across 16 route folders. Rather than edit each
   by hand, add a small wrapper:
   ```ts
   export function withDbFallback(route: string, handler) // in lib/api-response.ts
   ```
   It catches `isDbUnavailableError` → `apiDbUnavailable()` (and a single
   `captureRouteMessage("db_unavailable", route)`, not a full exception, to avoid a
   Sentry flood during an outage). Everything else rethrows, so the existing catch blocks still apply.
   Apply it to the five routes the store loads first (`groups`, `accounts`,
   `categories`, `transactions`, `budgets`) and `settings`, then the rest.
   Note: existing per-route `catch` blocks swallow the error before the wrapper sees
   it, so each catch needs a one-line `if (isDbUnavailableError(e)) return apiDbUnavailable();`.
   That is mechanical, but it touches every route.

4. **`app/api/health/route.ts`**: runs `SELECT 1` with a short timeout and returns
   `{ db: "ok" | "unavailable" }`. Clerk-protected like other API routes (the
   middleware already covers `/api`). Used only for recovery polling.

### Client

5. **`fetchJson` in `lib/budget-store.tsx`**: throw a typed `ApiError` that carries `status` and
   `code`, so callers can tell `DB_UNAVAILABLE` (and `TypeError: Failed to fetch`
   = device offline) from validation errors.

6. **`lib/connectivity.tsx`**: a small context exposing
   `status: "online" | "db-down" | "offline"`. It:
   - flips to `db-down` on any `DB_UNAVAILABLE` response, and to `offline` on network
     errors or `navigator.onLine === false`,
   - while not online, polls `/api/health` with backoff (5s → 10s → 30s → 60s cap),
     and also on `online` / `visibilitychange` events,
   - flips back to `online` on the first healthy response and emits `recovered`.

7. **Banner** in `DashboardHeader`: "Offline mode — showing data from 14:02.
   New transactions will sync when Bajeti reconnects." Plus a count of pending items.

Tier 0 alone is useful even before Tier 1: users get a clear message instead of
"Failed to fetch transactions".

---

## Tier 1 — Read-only snapshot

### Storage

- **IndexedDB** via `idb-keyval` (tiny) or a ~60-line wrapper. Avoid localStorage: transaction
  lists can be large, and the API is synchronous.
- Keys: `snapshot:{clerkUserId}:{groupId ?? "personal"}` →
  `{ v: 1, savedAt, groups, accounts, categories, transactions, budgetPlans, settings }`.
- `BudgetProvider` doesn't know the user id today; add `useAuth()` from
  `@clerk/nextjs`.

### Encryption at rest (decide before building)

The API returns decrypted notes, amounts and SMS bodies, so a raw snapshot would be
plaintext on disk. Proposal:
- Generate an AES-GCM key with WebCrypto, `extractable: false`, and store the `CryptoKey`
  object in IndexedDB (browsers store it as opaque). Encrypt the snapshot JSON with it.
- This protects against someone copying the browser profile, but not against XSS
  running in the origin. That is acceptable because XSS could read the live API anyway.
- On Clerk sign-out or a user change, delete all `snapshot:*`, `outbox:*` and the key.
- **Setting** "Keep a copy on this device for offline use" (default **on**). Turning it
  off wipes the copy. When it is off, Tier 0 still applies, but there is no snapshot.

### Store changes (`lib/budget-store.tsx`)

- On mount and on scope change, read the snapshot first and render it immediately with
  `stale: true`, then run `fetchData` as now.
- On a successful `fetchData`, write the snapshot. Debounce writes after mutations (about 1s).
- On a failure that is `DB_UNAVAILABLE` or offline: **do not** clear state, which is what the
  current catch does (`setTransactions([])` etc.). Keep the snapshot, set
  `stale: true` and `staleSince: savedAt`, and leave `error` null so pages render normally.
- Other errors keep today's behaviour.
- New state fields: `stale: boolean`, `staleSince: string | null`.

### Pages

- Dashboard, monthly, budgets and charts compute from the store, so they work as-is. Each one
  needs a quick check that a `stale` banner fits and that "Refresh" buttons are disabled.
- **Transactions page** (`app/dashboard/transactions/page.tsx`) paginates with its
  own fetch. When it is not online, fall back to filtering `store.transactions`
  client-side. The store holds only the latest 20, so the note says: "Showing your latest transactions saved on this device."
- **Server-dependent widgets** show a neutral "Unavailable offline" placeholder:
  pending balance card, messages inbox, counterparty rules and suggestions, assistant,
  voice dialog, groups page, settings save.
- **SettingsProvider** already caches in localStorage, so it needs no change beyond
  suppressing the save error.
- **FX rates / summary.** Check which dashboard numbers come from `/api/summary`
  instead of the store; cache that response in the snapshot too.

---

## Tier 2 — Outbox for new transactions

### Behaviour

- When `status !== "online"`, or when a create fails with `DB_UNAVAILABLE` or a network error,
  `addTransaction`:
  1. builds the request body exactly as today,
  2. ensures an `idempotencyKey`: **every** create gets
     `offline|{crypto.randomUUID()}` (today only SMS creates send one, so manual adds
     are not replay-safe; give manual creates a key in online mode too, it's free),
  3. writes `{ id: tempId, scope: groupId, body, createdAt, attempts: 0, state: "pending" }`
     to `outbox:{userId}`,
  4. inserts an optimistic `Transaction` with `id: "local:" + uuid` and `pending: true`
     into state, and returns it to the caller.
- Mutations other than creates throw `OfflineError("…not available offline")` when not
  online. The forms catch it and show a message, and the buttons render disabled from `status`.
- Edit or delete of a **pending** item rewrites or removes its outbox entry (no server call).

### Replay

- Triggered by `recovered`, on load when online and the outbox is non-empty, and by a manual
  "Sync now" button.
- Sequential, oldest first, one scope at a time, sending the `x-bajeti-group-id` from the
  entry, not the currently selected group.
- Per response:
  - `2xx` (including `status: "duplicate"`): drop the entry, then replace the `local:` row
    with the server row (or just `refetch()` once at the end).
  - `503 DB_UNAVAILABLE` / network error: stop, and wait for the next recovery.
  - `401`: stop, because the Clerk session expired; replay after re-auth.
  - `403` / `404` / `400`: mark `state: "failed"` with the error. Show it in a "Needs
    attention" sheet with Retry, Edit and Discard. Never auto-drop.
- Guard against two tabs replaying at once with the Web Locks API
  (`navigator.locks.request("bajeti-outbox", …)`). Idempotency keys make a double
  send harmless anyway, but the lock avoids noise.

### Server checks before Tier 2 ships

- [ ] `POST /api/transactions` honours the idempotency key for **non-SMS** keys. The code
      hashes with `sha256` and looks it up, so this looks right; add a test.
- [ ] Transfers: `createTransferPair` receives the hashed key. Confirm that a replay
      returns the existing pair instead of creating a second one.
- [ ] The key column is unique per (user/group, key). Concurrent replays should hit a
      constraint, not create two rows.
- [ ] Accounts or categories deleted while a create was queued: confirm the route returns
      a 4xx, not a 500.

### UI

- The pending row gets a small "Pending sync" badge (clock icon). Totals, budgets and charts
  include pending items, because that's what the user expects. A footnote under the totals
  reads "includes N unsynced".
- Attachments are disabled on offline creates, with the hint "Add attachments after it syncs".
- The voice dialog and SMS preview are disabled offline. They need the server for parsing.

---

## Mobile (Android, `bajeti6`)

### What's there today

- Native Kotlin/Compose app with Retrofit/OkHttp and Clerk. Every ViewModel fetches its own data
  (`OverviewViewModel`, `TransactionsViewModel`, `BudgetsViewModel`, …). There's no local
  cache and no Room. A failed load just sets `error` in the UI state.
- **Overview and the home-screen widget use `/api/summary`**, where totals are computed on the
  server. The app has no transaction list to recompute them from, so offline totals must come
  from a cached summary response.
- `ApiClient` (`data/SummaryApiService.kt`) has a `RetryInterceptor`. It retries **every**
  request, POSTs included, up to 3 times on any 5xx or `IOException`, with 1s/2s sleeps.
- WorkManager already handles SMS upload (`SmsInboxWorker`): `NetworkType.CONNECTED`
  constraint, `Result.retry()`, Clerk token from `Clerk.auth`. The outbox worker can copy this pattern.
- The SMS inbox already copes with outages. Messages stay on the phone, the worker uploads
  from a cursor and retries, so no change is needed there.
- `allowBackup="false"` is already set, so cached data won't end up in cloud backups.

### Existing bug to fix first (independent of offline mode)

`RetryInterceptor` resends `POST /api/transactions` after a 5xx or a read timeout. Manual
creates from `TransactionFormDialog` and the voice sheet send **no idempotency key** (only
SMS-based ones do). If the server saved the row but the response was lost, or the first
attempt timed out, the retry creates a **duplicate transaction**. Fix:
- Give every create an `idempotencyKey` (`"android|" + UUID`), generated once per save tap.
- In `RetryInterceptor`, only retry non-GET requests when they carry an idempotency key,
  and never retry a `503` with `code: "DB_UNAVAILABLE"` (honour `Retry-After` instead).
  Otherwise an outage costs ~3s per request and triples the load on a struggling database.

### Tier 0 (Android)

- `ApiError.kt`: add `Throwable.isDbUnavailable()` (an `HttpException` with 503 and a body
  `code == "DB_UNAVAILABLE"`) and `Throwable.isOffline()` (`IOException`: `UnknownHost`,
  `ConnectException`, `SocketTimeout`).
- `Connectivity` singleton: a `StateFlow<Online | DbDown | Offline>`. It is fed by those errors
  and by `ConnectivityManager.NetworkCallback`, and while degraded it polls `/api/health`
  with backoff.
- A banner in the scaffold (next to `GroupScopeTopBar`) reads: "Offline mode: showing data
  from 14:02".

### Tier 1 (Android): cache last responses

- Store the cache in **Room** (new dependency, plus KSP). One table,
  `cached_response(key, userId, groupId, json, savedAt)`, keyed by endpoint and query.
  It covers `summary?month=…`, `transactions` (first pages), `accounts`, `categories`,
  `budgets`, `groups` and `settings`. This is simpler than a full relational model, because
  the existing DTOs are reused through Gson.
- Encrypt `json` with an AES-GCM key from the **Android Keystore** (non-exportable), matching
  the web approach. Wipe the table and delete the key on sign-out or a user change.
- A small `CachedApi` wrapper does stale-while-revalidate: it emits the cached value first,
  then fetches. On `isDbUnavailable()` / `isOffline()` it keeps the cache and flags it
  `stale`. ViewModels switch from calling `ApiClient.summaryApi.x()` directly to collecting
  from `CachedApi`. Start with Overview, Transactions and Budgets.
- **Widget** (`WidgetWorkers.kt`): on failure it currently shows `apiErrorType = "network"`
  with no numbers. Use the cached summary instead, with a small "as of 14:02".
- Offline only: the assistant, voice parsing, SMS preview/bulk, rules and suggestions,
  groups and invites, attachments, and settings changes.

### Tier 2 (Android): outbox

- Room table `outbox(id, userId, groupId, body, idempotencyKey, createdAt, attempts, state, error)`.
- `createTransaction` in `OverviewViewModel` / `TransactionsViewModel` / the voice sheet: when not
  online, or when the call fails with DB-down or offline, insert the item into the outbox,
  show it immediately as "Pending sync", and enqueue `OutboxWorker`.
- `OutboxWorker`: a unique `OneTimeWorkRequest` with `NetworkType.CONNECTED` and exponential
  backoff. It replays items oldest first and applies the same response rules as web
  (2xx/duplicate → drop; 503/offline → `Result.retry()`; 401 → retry after re-auth;
  4xx → `failed`, shown in a "Needs attention" list). WorkManager runs it even if the app
  is closed, which web can't do.
- **Group header:** the `ApiClient` interceptor overwrites `x-bajeti-group-id` with the
  *currently selected* group on every request. Change it to set the header only when the
  request doesn't already have one, and have the worker set the entry's `groupId` explicitly.
  This applies decision 3.
- Sign-out (`SettingsViewModel.signOut`): if the outbox isn't empty, show a confirm dialog
  with the count before signing out (decision 2).
- Pending items are added to the cached summary locally (income/expense/balance) so the
  Overview and widget totals match what the user sees.

## Rollout

0. Android: fix the POST retry and idempotency bug (ship now, unrelated to offline).
1. Tier 0: server `isDbUnavailableError` + 503 + health, then the web banner and Android
   `Connectivity` + banner. The server change ships first; both clients work with or without it.
2. Tier 1 (setting on by default, can be turned off).
3. Tier 2, after the server idempotency checks above are confirmed with tests.
Android Tiers 1–2 follow the same order and can be built alongside web once Tier 0's server
part is live.

## Testing

- Unit (`node --test`, as with `test:sms-inbox`): `isDbUnavailableError` against
  captured Neon error fixtures; outbox state machine (pending → synced / failed /
  retry); snapshot encrypt/decrypt round-trip.
- Manual / e2e:
  - set a bad `DATABASE_URL` locally, load the dashboard, add a transaction, restore the URL,
    and confirm exactly one row is created;
  - repeat with a transfer;
  - DevTools "Offline" after load;
  - sign out while items are pending: confirm the data is wiped and the user is warned first.
  - Android: airplane mode → add a transaction → kill the app → reconnect, and confirm
    `OutboxWorker` syncs exactly one row; switch group before reconnecting, and confirm it lands
    in the original group; check the widget shows cached numbers while offline.

## Decisions (2026-12-16)

1. Keeping a copy on the device: **on by default**. Users can turn it off in Settings,
   which wipes the copy.
2. Signing out with unsynced items: **warn**, by showing a confirm dialog with the
   pending count. If the user continues, the items are discarded along with the copy.
3. Pending items sync to **the group they were created in**, whatever group the
   user is currently viewing.

## Open questions

1. Snapshot contents: since the ledger change, the store keeps only the latest 20
   transactions plus monthly totals from `/api/ledger`. A snapshot of that is small, and the
   dashboard, monthly and charts views work from it. Offline, the transactions page would only
   have those 20. Should Tier 1 also cache the pages the user last loaded?

## Tier 3 (web): what was built

- `app/manifest.ts` makes the app installable (`start_url: /dashboard`). `public/sw.js` is
  registered in production only, by `components/service-worker-registrar.tsx`.
- The service worker caches `/_next/static/*` and icons (cache first). It also caches full-page
  loads under `/dashboard`: network first, falling back to that page, then `/dashboard`, then
  `public/offline.html`. It never caches `/api/*`, so it stores no financial data.
- Cached pages are dropped when Clerk reports that nobody is signed in (`clear-user-pages` message).
- Known rough edge: a dashboard page opened offline that was never cached gets the `/dashboard`
  HTML. React logs a hydration mismatch (#418), renders on the client and lands on `/dashboard`.
  Until Tier 1 exists, the offline shell has no data to show.
