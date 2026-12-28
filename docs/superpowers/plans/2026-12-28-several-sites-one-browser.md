# Several Sites in One Browser Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two or more shared sites work side by side in one browser.

**Architecture:** The first open tunnel is served at the scope root, each further one under `_peerpages/s/<id>/`. The Service Worker keeps one entry per site and routes a request by its path, then by the page that made it. The connect tab remembers its id and claim, so the worker can rebuild its state after being killed.

**Tech Stack:** TypeScript, Vite, Vitest, Playwright (Chromium). No new dependencies. No Go or protocol change.

**Spec:** `docs/superpowers/specs/2026-12-28-several-sites-one-browser-design.md`

## Global Constraints

- Work on branch `several-sites`, cut from `signed-in-apps`. Before Task 1 run `npm ci` in `web/`, then `make test` and `npm run e2e`; all green, or stop and report.
- A site id is exactly 16 lowercase hex characters. It only routes; it is never derived from the visitor id or the peer-id.
- An unknown or closed id never falls back to another site.
- A single site stays at the scope root, and its responses are not changed.
- `isCrossSiteWrite` runs before any routing.
- Code, comments and docs are English; comments say why.
- Every task ends with `make lint` clean. Tasks 2 to 6 update `[Unreleased]` in `CHANGELOG.md`.

## Review Focus

1. The connect tab of the root site is refreshed while another site is open: it gets the root back and the other keeps its address (Task 6).
2. The worker is killed while the root site is reconnecting: a new tunnel must not take the root (Task 3).
3. A connect tab is duplicated, which copies its id: closing the copy leaves the original working (Task 3).
4. A connect tab from before this change is still open when the new worker takes over: it keeps working at the root (Task 3).
5. `<base href="/">` is split across two chunks: it is still rewritten (Task 4).

---

### Task 1: Check the three browser assumptions (throwaway)

**Files:** only in a scratch directory outside the repository. Nothing here is committed.

- [ ] **Step 1: A bare worker.** Serve a page at `/p/x/` and a worker with scope `/` that reports `(await clients.get(event.clientId)).url` and `request.referrer`. After `history.pushState({}, "", "/other")`, `fetch("/data")` must still report a client URL under `/p/x/`.
- [ ] **Step 2: The redirect.** From `/p/x/`, submit a POST form with `a=1` to `/save`. The worker answers `Response.redirect("/p/x/save", 307)`. The second request must be a POST whose body the worker reads as `a=1`, with a referrer under `/p/x/`.
- [ ] **Step 3: Blazor.** Create an app with `dotnet new blazor --interactivity Server --all-interactive`. Serve it behind a small proxy that strips `/p/x`, forwards WebSockets, and turns `<base href="/">` into `<base href="/p/x/">`. The counter must count, and the menu links must navigate with the address staying under `/p/x/`.
- [ ] **Step 4: Report.** If any check fails, stop: the design goes back to the owner. Otherwise record the Chromium version and the three results under "Risks to check first" in the spec, and commit — `Spec: the browser assumptions hold`

### Task 2: Addresses and routing rules

**Files:**
- Create: `web/src/sites.ts`, `web/src/sites.test.ts`
- Modify: `web/src/base.ts`, `web/src/base.test.ts`

**Interfaces:**
- Produces in `base.ts`: `SITES_DIR = "_peerpages/s/"`; `isAppShellPath` returns false for anything under it
- Produces in `sites.ts`, free of DOM and worker types:
  - `validSiteId(id: string): boolean`
  - `sitePrefix(scope: string, id: string): string`, e.g. `/PeerPages/_peerpages/s/0123456789abcdef/`
  - `type Route = { kind: "site"; id: string; path: string } | { kind: "redirect"; to: string } | { kind: "root"; path: string } | { kind: "unknown" }`
  - `route(req: { url: string; mode: string; referrer: string; clientUrl: string | null }, scope: string): Route`
  - `prefixLocation(value: string, prefix: string): string`
  - `keepReferrer(policy: string | null): string | null`

`path` is what the local server gets: it starts with `/` and includes the query. For a request outside a prefix, `route` looks at `clientUrl` first and then `referrer`; a navigation uses `referrer` only. Both must be on the request's own origin.

- [ ] **Step 1: Write the failing tests**, each for the scopes `/` and `/PeerPages/`. `P` is the prefix of `0123456789abcdef`, `S` the scope.

| Request | Expected |
|---|---|
| `P` + `a/b?q=1` | site, path `/a/b?q=1` |
| `P` without its last slash, navigation | redirect to `P` |
| `S_peerpages/s/XYZ/a` | unknown |
| `S` + `style.css`, client under `P` | site, path `/style.css` |
| `S` + `style.css`, client `about:srcdoc`, referrer under `P` | site, path `/style.css` |
| navigation to `S` + `about?q=1`, referrer under `P` | redirect to `P` + `about?q=1` |
| navigation to `S` + `about`, empty referrer | root, path `/about` |
| `S` + `style.css`, client at `S` | root, path `/style.css` |
| navigation to `S`, referrer on another origin with the same path as `P` | root |

  - `prefixLocation`: `/login?x=1` becomes `P` + `login?x=1`; `//host/x`, `https://host/x`, `next` and an empty string are unchanged.
  - `keepReferrer`: `no-referrer`, `origin`, `strict-origin` and `unsafe-url, no-referrer` give `same-origin`; `strict-origin-when-cross-origin`, `same-origin` and `null` are unchanged. The last recognised value in the list decides, as in browsers.
  - `base.test.ts`: `_peerpages/s/` and everything below it is not app shell; `_peerpages/s` and `_peerpages/style.css` are.

- [ ] **Step 2: Run, expect failure.** `cd web && npx vitest run src/sites.test.ts src/base.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** — `Web: an address for each shared site`

### Task 3: The registry of open sites

**Files:**
- Create: `web/src/site-registry.ts`, `web/src/site-registry.test.ts`
- Modify: `web/src/bridge.ts`

**Interfaces:**
- Consumes: `RECONNECT_WINDOW_MS` from `bridge.ts`
- Produces in `bridge.ts`:
  - `type SiteClaim = "root" | "prefix"`
  - `bridge-tunnel-ready`, `bridge-tunnel-gone` and `bridge-tunnel-reconnecting` gain `siteId: string`; `ready` also gains `claim: SiteClaim | null`
  - `BridgeProbeReply` gains `siteId: string` and `claim: SiteClaim | null`
  - `BridgeSiteAssigned { type: "bridge-site-assigned"; claim: SiteClaim }`, sent on the port that came with `ready`
- Produces in `site-registry.ts`:
  - `interface ProbeResult { clientId: string; siteId: string; claim: SiteClaim | null; hasTunnel: boolean }`
  - `class SiteRegistry` with `constructor(deps: { probe(clientId: string): Promise<ProbeResult | null>; probeAll(): Promise<ProbeResult[]>; now(): number })`
  - `ready(clientId: string, siteId: string, claim: SiteClaim | null): Promise<SiteClaim>`
  - `gone(clientId: string, siteId: string): void`
  - `reconnecting(clientId: string, siteId: string): void`
  - `find(site: string | "root"): Promise<string | null>`, giving a client id
  - `isReconnecting(site: string | "root"): boolean`
  - `waitFor(site: string | "root", ms: number): Promise<void>`

Rules:
- `ready` calls run one after another, and `find` waits for a running one. Otherwise two tabs could both take the root.
- `ready` keeps a `"prefix"` claim. With `"root"` or `null` it gives the root unless another site id holds it, after `probeAll`.
- A tab holds the root when its claim is `"root"`, even while `hasTunnel` is false. The page drops the claim once it gives up (Task 5).
- `gone` is ignored unless the client id is the entry's current one.
- An entry is trusted for 5 seconds before it is probed again, as `TUNNEL_TRUST_MS` does today. The constant and the waiting logic move here from `sw.ts`.
- A message or probe reply without `siteId` comes from an older page: it is the site `""` with the claim `"root"`.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `the first site gets the root, the second a prefix` | also when both call `ready` without awaiting |
| `a claim survives a reconnect` | reconnecting, then ready: same claim, for both kinds |
| `the root is free after its site is gone` | the open prefixed site stays `"prefix"`, the next new one gets `"root"` |
| `a restarted worker learns the claims from the tabs` | a new registry finds both sites through `probeAll` |
| `a restarted worker does not give away a reconnecting root` | reply `claim: "root", hasTunnel: false`; a new site gets `"prefix"` |
| `closing a duplicated tab keeps the original` | two clients, one id; `gone` from the newer, `find` gives the older |
| `a late gone from an old client is ignored` | |
| `a page from before the change holds the root` | |
| `waiters are released per site` | `ready` for one leaves the other's waiter pending |
| `an unknown site is not found` | `find` gives `null` while other sites are open |

- [ ] **Step 2: Run, expect failure.** `cd web && npx vitest run src/site-registry.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** — `Web: a registry of open sites`

### Task 4: Rewrite `<base href="/">`

**Files:**
- Create: `web/src/base-href.ts`, `web/src/base-href.test.ts`

**Interfaces:**
- Consumes: `INJECT_SCAN_LIMIT` from `inject.ts`
- Produces: `rewriteBaseStream(prefix: string): TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>`

It buffers until the tag, `</head>`, `<body` or `INJECT_SCAN_LIMIT` bytes, then passes everything through. Search the buffer decoded as `latin1`, so a text index is a byte index.

- [ ] **Step 1: Write the failing tests.** With the prefix `/p/`:
  - `<base href="/">`, `<base href='/'>`, `<base href=/>`, `<BASE target="_self" HREF = "/" />`: the value becomes `/p/`, all other bytes stay.
  - Unchanged: `<base href="/app/">`, `<base href="https://x/">`, `<basefont href="/">`, `<a href="/">`, and a tag after `</head>`.
  - The tag split at every byte position gives the same result as unsplit.
  - Turkish text before the tag, in UTF-8 and in windows-1254 bytes, is unchanged.
  - A body over the limit without `<head>` and an empty body pass through unchanged.
- [ ] **Step 2: Run, expect failure.** `cd web && npx vitest run src/base-href.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** — `Web: a site's base tag can follow its address`

### Task 5: Wire up the worker and the connect tab

**Files:**
- Create: `web/src/site-id.ts`, `web/src/site-id.test.ts`, `web/e2e/several-sites.spec.ts`
- Modify: `web/src/sw.ts`, `web/src/page-bridge.ts`, `web/src/page-bridge.test.ts`, `web/src/main.ts`, `web/e2e/signed-in.spec.ts`

**Interfaces:**
- Consumes: everything produced by Tasks 2 to 4
- Produces:
  - `site-id.ts`: `siteId(storage?: () => Storage): string`, `savedClaim(storage?: () => Storage): SiteClaim | null`, `saveClaim(claim: SiteClaim | null, storage?: () => Storage): void`. Keys `peerpages:site` and `peerpages:claim`. Blocked storage falls back to memory, as in `visitor-id.ts`.
  - `page-bridge.ts`: `announceTunnelReady(): Promise<SiteClaim>`. No answer within 3 seconds means an older worker, so it resolves to `"root"`.

- [ ] **Step 1: Write the failing unit tests.** `site-id.test.ts`: the id is valid, stable across calls, and works with a `storage` that throws; a claim is saved and cleared. `page-bridge.test.ts`: `ready` carries the id and claim; the answer is saved and returned; without an answer it resolves to `"root"` after 3 seconds (fake timers).
- [ ] **Step 2: Write the failing e2e test** in `several-sites.spec.ts`, on `http://localhost:4174`. One agent, with the test site as `default` and a small Node server as `admin`, opened in that order through `#link-site`. The Node server's page uses a root-absolute stylesheet, a root-absolute link and a `fetch("/who")`; every answer names the site. Assert that the first tab is at `/`, the second under `/_peerpages/s/`, and that each still shows its own content after a reload, a link click and a `fetch`.
- [ ] **Step 3: Run both, expect failure.** `cd web && npx vitest run src/site-id.test.ts src/page-bridge.test.ts` and `npx playwright test several-sites`
- [ ] **Step 4: Change `sw.ts`.**
  - Replace the module's tunnel state with a `SiteRegistry`. Probe all windows in parallel.
  - `handle` runs `isCrossSiteWrite`, then `route`. `redirect` is answered with a 307. `unknown`, and a site with no client, gives today's answers: the connect screen for a navigation, a 503 otherwise. The one retry waits for the same site.
  - For a prefixed site, `buildResponse` applies `prefixLocation`, `keepReferrer` and, for HTML, `rewriteBaseStream` before the shim's injection.
  - `bridge-ws-open` is routed with `route`, using the sender's URL as `clientUrl` and the scope plus the message's path as `url`. The shim itself does not change.
- [ ] **Step 5: Change the connect tab.** Probe replies and announcements carry the id and claim. `#link-site` points at `BASE_PATH` or `sitePrefix(BASE_PATH, id)`, and has no `href` until the claim is known. Clear the claim when a tunnel is lost with no supervisor to rebuild it.
- [ ] **Step 6: Fix the count in `signed-in.spec.ts`.** The connect tab now has three `sessionStorage` keys. The assertion that the site's tab has none stays.
- [ ] **Step 7: Run everything.** `make test`, then `cd web && npm run e2e`. Expected: PASS, with no other existing test edited.
- [ ] **Step 8: Commit** — `Web: several sites open side by side`

### Task 6: Prove the hard cases, then document

**Files:**
- Modify: `web/e2e/several-sites.spec.ts`
- Modify: `README.md`, `docs/BRIEF.md`, `docs/SECURITY.md`, `docs/MANUAL-TEST.md`, `web/src/sw.ts` (only if a test finds a bug)

- [ ] **Step 1: Add the e2e tests.** Two agents, each with its own test site and `--inject-ws-shim`, both open in one context.

| Test | Asserts |
|---|---|
| `each site keeps its own sign-in` | sign in as `ada` on the first and `grace` on the second; `/account/me` and the account socket name the right one on both; the second's address stays under its prefix after the form's redirect |
| `closing one leaves the other` | close the root's connect tab: the other still loads, and a root navigation reaches the connect screen, not the other site |
| `dropping one leaves the other` | `dropPeer()` on one: the other answers at once, and the dropped one comes back at the same address |
| `a refreshed connect tab keeps its address` | for the root and for the prefixed site |
| `a restarted worker still finds both` | stop it with CDP `ServiceWorker.stopAllWorkers`, then load both |
| `a hidden referrer still reaches the right site` | the prefixed site sends `Referrer-Policy: no-referrer`; its root-absolute link stays on that site |
| `another website cannot post to a prefixed site` | 403, as in `signed-in.spec.ts` |

- [ ] **Step 2: Run them.** `cd web && npx playwright test several-sites`. Expected: PASS. Fix the code, not the test, if one fails.
- [ ] **Step 3: Update the documents.**
  - README: replace "One active tunnel per origin" with the new behaviour and the spec's three limits.
  - `BRIEF.md` section 8: the decision and why the root goes to the first site.
  - `SECURITY.md`: sites open in one browser share an origin, so they can read each other's `localStorage` and pages; use separate domains for sites that do not trust each other.
  - `MANUAL-TEST.md`: the two-tab checklist, plus the owner's Blazor app opened second.
- [ ] **Step 4: Run everything once more.** `make lint && make test`, then `cd web && npm run e2e`. Expected: PASS.
- [ ] **Step 5: Commit** — `Several sites: hard cases and documents`
