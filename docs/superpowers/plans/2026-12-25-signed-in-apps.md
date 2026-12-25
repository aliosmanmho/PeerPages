# Signed-in Apps Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A visitor can sign in to a cookie-based local app through PeerPages, use its WebSocket, and stay signed in across a dropped tunnel.

**Architecture:** The connect tab holds a secret visitor id and sends it in the encrypted `offer`. The agent keeps one cookie jar per visitor id and target, and hands that jar to both the HTTP proxy and the WebSocket dialer. The app shell moves under `_peerpages/`, so a site shared at a domain root keeps its own paths.

**Tech Stack:** Go 1.27 (`net/http/cookiejar`, `coder/websocket`), TypeScript, Vite, Vitest, Playwright (Chromium). No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-25-signed-in-apps-design.md`

## Global Constraints

- Work on branch `signed-in-apps`, cut from `main`. Before Task 1 run `npm ci` in `web/`, then `make test`; both suites must be green, or stop and report.
- A protocol change updates the definition, the shared vectors, Go and TypeScript together (`CONTRIBUTING.md`).
- Signaling version stays `1`; a message without `vid` keeps its exact current canonical form.
- `vid` is a credential: exactly 32 lowercase hex characters, never logged, never in a URL.
- Jars: idle expiry 24 hours, at most 64 stored, never evict one with a live connection.
- Cookie support is always on; no new CLI flag.
- Code, comments and docs are English; comments say why.
- Every task ends with `make lint` clean and the CHANGELOG's `[Unreleased]` section updated.

## Review Focus

1. The app signs the visitor out with an expired cookie: the next request carries no cookie (Task 2).
2. The tunnel reconnects before the agent has dropped the old session: both share one jar, and closing the old one does not lose it (Task 2).
3. A page fires many requests at once while cookies change: no data race (Task 2, under `-race`).
4. The browser blocks `sessionStorage`: the tunnel still opens, and reconnects in that tab keep the session (Task 4).
5. The agent restarts: the visitor is signed out cleanly and can sign in again without a refresh of the connect tab (Task 6).

---

### Task 1: `vid` in the signaling protocol

**Files:**
- Modify: `protocol/signaling.md`, `protocol/signaling-testvectors.json`
- Modify: `agent/internal/signaling/signaling.go`, `web/src/nostr/signaling.ts`
- Test: `agent/internal/signaling/vectors_test.go`, `web/src/nostr/signaling.test.ts` (both read the vectors)

**Interfaces:**
- Produces (Go): `Msg.VisitorID string`; `const VisitorIDLength = 32`; `func ValidVisitorID(id string) bool`
- Produces (TS): `OfferMsg.vid?: string`; `VISITOR_ID_LENGTH = 32`; `validVisitorID(id: string): boolean`

- [ ] **Step 1: Define it in `signaling.md`.** `vid` is optional, on `offer` only, exactly 32 lowercase hex. Canonical order: `v, t, sid, sdp`, then `target`, then `vid`, each only when present. State that it is a credential, and that without it cookies last for one connection.
- [ ] **Step 2: Add vectors.** `limits.visitorIDLength: 32`. Valid: `offer-vid`, `offer-target-vid`. Invalid, all `bad-field`: `offer-vid-empty`, `offer-vid-null`, `offer-vid-number`, `offer-vid-short` (31), `offer-vid-long` (33), `offer-vid-uppercase`, `offer-vid-not-hex`. Use `0123456789abcdef0123456789abcdef` as the valid value.
- [ ] **Step 3: Run both suites, expect the new vectors to fail.** `cd agent && go test ./internal/signaling/` and `cd web && npx vitest run src/nostr/signaling.test.ts`
- [ ] **Step 4: Implement both codecs.** Treat presence as `target` does: an empty string or `null` is `bad-field`, not "absent". Error text must not contain the value.
- [ ] **Step 5: Run both again.** Expected: PASS.
- [ ] **Step 6: Commit** — `Signaling: an offer can carry a visitor id`

### Task 2: The cookie jar store

**Files:**
- Create: `agent/internal/cookies/cookies.go`
- Test: `agent/internal/cookies/cookies_test.go`

**Interfaces:**
- Produces:
  - `const DefaultMaxJars = 64`, `const DefaultIdleTTL = 24 * time.Hour`
  - `type Config struct { MaxJars int; IdleTTL time.Duration; Now func() time.Time }` (zero values mean the defaults)
  - `func New(cfg Config) *Store`
  - `func (s *Store) Acquire(visitorID, targetName string) (jar http.CookieJar, release func())`

`release` is idempotent. An empty `visitorID` returns a fresh jar that is never stored. Expiry and eviction run inside `Acquire`; idle time counts from the last release. If all 64 are live, store one more rather than evict: `--max-sessions` already bounds live ones.

The returned jar wraps `cookiejar.Jar`: it turns the URL scheme into `https` on both read and write, and clears `Domain` on a copy of each cookie before storing.

- [ ] **Step 1: Write the failing tests**

| Test | Asserts |
|---|---|
| `TestSameVisitorSameJar` | a cookie set, released, and re-acquired with the same id and target is still there |
| `TestVisitorsAndTargetsAreApart` | another id, or another target, sees no cookie |
| `TestEmptyVisitorIsNeverShared` | two `Acquire("", "default")` calls do not share |
| `TestSecureCookieOnHTTPTarget` | `Secure` set from `http://localhost:3000/` is returned for that URL |
| `TestDomainAttributeIsDropped` | `Domain=example.com` from `localhost` is stored and returned |
| `TestPathIsHonoured` | `Path=/admin` is not sent to `/` |
| `TestExpiredCookieIsRemoved` | `MaxAge: -1` removes it |
| `TestIdleJarExpires` | gone at 24h + 1s after release; a held jar survives |
| `TestEvictsLeastRecentlyUsedIdle` | with `MaxJars: 2`, a third evicts the oldest idle jar and never a held one |
| `TestOverlappingSessions` | two acquires of one id, release the first twice: the jar is still held |
| `TestConcurrentUse` | 16 goroutines set and read one jar and acquire others |

- [ ] **Step 2: Run, expect a build failure.** `cd agent && go test -race ./internal/cookies/`
- [ ] **Step 3: Implement the package.**
- [ ] **Step 4: Run again.** Expected: PASS with `-race`.
- [ ] **Step 5: Commit** — `Agent: a cookie jar per visitor and target`

### Task 3: Use the jar for HTTP and WebSocket

**Files:**
- Modify: `agent/internal/proxy/proxy.go`, `agent/internal/proxy/headers.go`
- Modify: `agent/internal/wsbridge/wsbridge.go`
- Modify: `agent/internal/connect/connect.go`
- Modify: `agent/internal/cli/nostr.go`, `agent/internal/cli/manual.go`, `agent/internal/cli/serve.go`
- Test: `headers_test.go`, `proxy_test.go`, `wsbridge_test.go`, `agent/internal/connect/cookies_test.go` (new)

**Interfaces:**
- Consumes: `cookies.Store.Acquire`, `signaling.Msg.VisitorID`
- Produces:
  - `proxy.Config.Jar http.CookieJar`, `wsbridge.Config.Jar http.CookieJar` (nil: no cookies)
  - `type ProxyFactory func(targetName string, jar http.CookieJar) (tunnel.Proxy, error)`
  - `type WSDialerFactory func(targetName string, jar http.CookieJar) (tunnel.WSDialer, error)`
  - `connect.Config.Cookies *cookies.Store` (nil: `connect.New` makes a default one)

- [ ] **Step 1: Write the failing tests**
  - `headers_test.go`: replace `TestSanitizeResponseHeadersSetCookie`; `set-cookie` is absent from the result. A visitor's `cookie` header is absent from the sanitized request.
  - `proxy_test.go`, `TestCookiesRoundTrip`: the upstream sets two cookies in one 302 response; the next request carries both; the visitor's response has no `set-cookie`.
  - `wsbridge_test.go`, `TestHandshakeCarriesCookies`: the handshake has the jar's cookie, and `Origin` is still the target's.
  - `connect/cookies_test.go`: `TestReconnectKeepsJar` (same `vid`, new `sid` and keypair: same jar), `TestVisitorsDoNotShareJar`, `TestReleaseOnDrop` (after `bye` the jar can expire), and `TestVisitorIDIsNotLogged` (debug log output does not contain the `vid`).
- [ ] **Step 2: Run, expect failures.** `cd agent && go test ./internal/proxy/ ./internal/wsbridge/ ./internal/connect/`
- [ ] **Step 3: Implement.** Put the jar on the default `http.Client`, and pass `DialOptions.HTTPClient` for the WebSocket. Acquire in `onOffer` and store `release` in the placeholder `visitorSession` before it enters the map, so a `bye` during setup cannot leak it. Call it from `dropSession` and `closeAll`. Manual signaling acquires with an empty id.
- [ ] **Step 4: Run the whole agent suite.** `cd agent && go test -race ./...` Expected: PASS.
- [ ] **Step 5: Commit** — `Agent: cookies stay on the owner's machine and follow the visitor`

### Task 4: The visitor id in the connect tab

**Files:**
- Create: `web/src/visitor-id.ts`
- Modify: `web/src/nostr/connect.ts`, `web/src/main.ts`
- Test: `web/src/visitor-id.test.ts`

**Interfaces:**
- Consumes: `OfferMsg.vid`, `validVisitorID`
- Produces: `visitorId(pubkey: string, target: string, storage?: () => Storage): string` (default `() => sessionStorage`); `ConnectOptions.visitorId?: string`

The storage key is `peerpages:vid:<pubkey>:<target>`. `storage` is a function because reading `sessionStorage` can itself throw.

- [ ] **Step 1: Write the failing tests:** the result passes `validVisitorID`; a second call returns the same id; another pubkey or target returns a different id; an invalid stored value is replaced; when `storage` throws, or `setItem` throws, the id is valid and the second call returns the same one.
- [ ] **Step 2: Run, expect failure.** `cd web && npx vitest run src/visitor-id.test.ts`
- [ ] **Step 3: Implement,** with a module-level `Map` as the fallback. `openNostrSession` passes the id; `connectToAgent` puts it in the first offer and in every repeat.
- [ ] **Step 4: Run all web unit tests.** `cd web && npm test` Expected: PASS.
- [ ] **Step 5: Commit** — `Web: the connect tab remembers who the visitor is`

### Task 5: The app shell under `_peerpages/`

**Files:**
- Move: `web/connect/index.html` to `web/_peerpages/connect/index.html` (its site link becomes `../../`, still `rel="noopener"`)
- Modify: `web/src/base.ts`, `web/src/bridge.ts`, `web/src/sw.ts`, `web/vite.config.ts`, `web/vite.shim.config.ts`, `web/vite.sw.config.ts`, `web/playwright.config.ts`
- Modify: `CONNECT` in every `web/e2e/*.spec.ts` that has it; output checks in `.github/workflows/ci.yml` and `pages.yml`
- Create: `agent/testdata/site/assets/site.css`, `agent/testdata/site/connect/index.html`
- Test: `web/src/base.test.ts`, `web/src/ws-shim.test.ts`, `web/e2e/root.spec.ts` (new)

**Interfaces:**
- Produces: `SHELL_DIR = "_peerpages/"` in `base.ts`; `CONNECT_PATH = BASE_PATH + "_peerpages/connect/"`; `WS_SHIM_FILE = "_peerpages/ws-shim.js"`. A root-base preview on port `4174`.

- [ ] **Step 1: Write the failing unit tests.** `isAppShellPath` is true only for `sw.js`, `_peerpages` and anything under `_peerpages/`. It is false for `connect/`, `assets/x.js`, `ws-shim.js`, `favicon.ico` and `_peerpages-other/`, with base `/PeerPages/` and with base `/`. `scopeFromSrc` still finds `/PeerPages/` and `/`.
- [ ] **Step 2: Run, expect failure.** `cd web && npx vitest run src/base.test.ts src/ws-shim.test.ts`
- [ ] **Step 3: Implement.** Set Vite's `assetsDir` to `_peerpages/assets`. `sw.js` stays at the scope root, because its location sets its scope. The three Vite configs read `PEERPAGES_OUT_DIR` (default `dist`), so Playwright can build and serve a second copy with base `/` from `dist-root`; add that folder to `.gitignore`.
- [ ] **Step 4: Write `root.spec.ts`:** with the tunnel open at `http://localhost:4174/`, `/connect/` shows the test site's own page, `/assets/site.css` returns the test site's CSS, and an app shell refresh at `/_peerpages/connect/` reconnects.
- [ ] **Step 5: Run everything.** `make test && make e2e` Expected: PASS, old specs included.
- [ ] **Step 6: Update the URL table in `docs/DEV.md` and the paths in `docs/MANUAL-TEST.md` and `docs/WEBSOCKET.md`.**
- [ ] **Step 7: Commit** — `Web: the app shell no longer takes the shared site's paths`

### Task 6: Refuse cross-site writes, and prove sign-in end to end

**Files:**
- Create: `web/src/cross-site.ts`, `web/src/cross-site.test.ts`, `web/e2e/signed-in.spec.ts`
- Create: `agent/internal/testsite/account.go`, `agent/internal/testsite/account_test.go`
- Modify: `web/src/sw.ts`, `web/src/main.ts`, `web/e2e/globals.d.ts`, `agent/internal/testsite/testsite.go`

**Interfaces:**
- Produces: `isCrossSiteWrite(req: { mode: string; method: string; referrer: string }, origin: string): boolean`
- Produces: `window.__peerpages.dropPeer(): void`, beside the existing test hooks; closes the current peer connection so the supervisor reconnects
- Produces, on the test site:
  - `GET /account/login`: a form with a `name` field and a hidden `token`; sets `csrf` and `theme` cookies in one response
  - `POST /account/login`: 400 unless `token` equals the `csrf` cookie; otherwise sets `session` (`HttpOnly; Secure; SameSite=Strict`) and redirects to `/account/me`
  - `GET /account/me`: the name in `#who`, or a redirect to the login page
  - `POST /account/logout`: expires `session`
  - `/account/ws`: 401 without a session; otherwise sends the name

- [ ] **Step 1: Write the failing unit tests.** `isCrossSiteWrite` is true for a `navigate` POST whose referrer is another origin, empty, or `about:client`. It is false for the same POST from our own origin, for a `navigate` GET or HEAD from anywhere, and for a non-`navigate` POST (only our own pages can send one through this worker).
- [ ] **Step 2: Implement it, and use it first in `handle()`:** answer 403 `text/plain`, body `peerpages: refused a form sent from another site\n`.
- [ ] **Step 3: Build the account pages, with a Go test per route above.** `cd agent && go test ./internal/testsite/` Expected: PASS.
- [ ] **Step 4: Write `signed-in.spec.ts`** (base `/` on port 4174, agent with `--inject-ws-shim`):
  1. Sign in as `ada`; `#who` says `ada`; `/account/ws` sends `ada`; `document.cookie` is empty; the site tab's `sessionStorage` has no `peerpages:vid:` key.
  2. Drop the tunnel with `window.__peerpages.dropPeer()`, wait for `reconnects() > 0`: still `ada`. Refresh the connect tab: still `ada`.
  3. A second browser context on the same agent lands on the login page.
  4. After logout, `/account/me` lands on the login page.
  5. After `agent.restart()`, `/account/me` lands on the login page, and signing in again works with no refresh of the connect tab.
  6. A page on another origin submits a form to `/account/logout`: status 403, and the visitor is still `ada`.
- [ ] **Step 5: Run.** `cd web && npx playwright test signed-in` Expected: PASS.
- [ ] **Step 6: Commit** — `Sign-in works through the tunnel`

### Task 7: Documents, root deploy and the real app

**Files:**
- Modify: `README.md`, `docs/SECURITY.md`, `docs/BRIEF.md` (section 8), `docs/DEV.md`
- Create: `docs/root-deploy/pages.yml`

- [ ] **Step 1: Document.** README: cookies work, and the limits (agent restart signs out, `document.cookie`, OAuth, `no-referrer` forms). SECURITY: `vid` as a credential, cookies held by the agent, `SameSite=Strict` acting like `Lax`, and that every site on one `github.io` origin shares it, which is why a root deploy should host nothing else. BRIEF: the decisions, and a correction: a controlled page's root-absolute subresources do reach the worker; `sw.ts` skips them, and only navigations are structurally out of scope.
- [ ] **Step 2: Write `docs/root-deploy/pages.yml`,** a workflow for a repository named `<org>.github.io`: check out `aliosmanmho/PeerPages`, build with base `/`, deploy with the same Pages actions as `pages.yml`, on `workflow_dispatch`. `docs/DEV.md` explains it and `--app-url https://<org>.github.io/`.
- [ ] **Step 3: Full check.** `make lint && make test && make e2e` Expected: all PASS.
- [ ] **Step 4: Try the real Blazor app.** Serve the root build locally, run `peerpages serve --target http://localhost:30082 --inject-ws-shim --app-url http://localhost:4174/`, sign in with a local fixture account, open a character, send a message, get an answer, drop the tunnel, and confirm the visitor is still signed in. Record the result in `docs/MANUAL-TEST.md`, without credentials.
- [ ] **Step 5: Commit** — `Docs: sharing apps that need a sign-in`

Pushing, opening a pull request and publishing the root site each need the owner's word. The owner creates the GitHub organization.
