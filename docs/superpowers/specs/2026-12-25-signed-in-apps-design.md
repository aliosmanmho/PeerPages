# Carrying apps that need a sign-in

Status: draft, awaiting approval.

## Why

PeerPages shows a local site well until the site needs a sign-in. The owner
wants to send a link to people they know and have them use a real app:
sign in, click through it, hold a live conversation. The reference app is
A private Blazor app (Blazor Server, cookie sign-in,
antiforgery tokens, `<base href="/">`, one WebSocket per page).

## What breaks today

- **Cookies.** The Service Worker answers with a synthesized `Response`, and
  browsers ignore `Set-Cookie` on those. The cookie never comes back, so
  sign-in and every antiforgery-protected form fail. The agent also keeps only
  the first `Set-Cookie` of a response.
- **Identity.** Every reconnect is a new keypair and a new `sid`, so nothing
  ties a returning visitor to an earlier session.
- **Root paths.** Under `/PeerPages/`, navigations to `/c/x` leave the scope.
- **Name collisions.** At a domain root the app shell's own `/assets/`,
  `/connect/`, `/ws-shim.js` and `/favicon.ico` shadow the shared site's.

## Goals

1. A visitor signs in to a cookie-based app and stays signed in across page
   loads, a dropped tunnel, and a refresh of the connect tab.
2. The app's WebSocket carries the same cookies.
3. Two visitors never share a session.
4. A root deploy works without buying a domain, with no path collisions.

## Non-goals

- Public hosting: many visitors, SEO, or removing the tunnel-owner tab.
- Firefox and Safari verification.
- Google or other OAuth sign-in (the provider needs a fixed return address).
- Sites whose JavaScript reads or writes `document.cookie`.
- Sessions that survive an agent restart.

## Approaches

| | Trade-off |
|---|---|
| **Jar in the agent, tied to a visitor id (chosen by the owner)** | The sign-in cookie never reaches the browser; Go's `cookiejar` applies the rules. Lost on agent restart; invisible to page scripts. |
| Store in the visitor's browser | Survives an agent restart, but we would write the cookie rules ourselves and `HttpOnly` would mean nothing. |
| Jar in the agent, one per connection | Simplest, but every drop signs the visitor out. Rejected. |

For root paths, rewriting paths inside pages was rejected: it is fragile
against apps that do their own routing, as Blazor does.

## Design

### Visitor id
- The connect page creates 128 random bits (32 lowercase hex) and keeps them in
  `sessionStorage`, keyed by agent and target.
- It travels as an optional `vid` field on `offer`, inside NIP-44. An older
  agent ignores it. A malformed value is `bad-field`.
- With no `vid` (an old page, manual signaling) the jar lives for that
  connection only.
- It is a credential: never logged, never put in a URL. The shared site must be
  opened with `noopener`, because a tab opened with an opener inherits
  `sessionStorage`.

### Cookie jar (agent)
- One jar per visitor id **and** target, used by both the HTTP proxy and the
  WebSocket dialer.
- `Set-Cookie` is stored, every value of it, and removed from the response.
  A `Cookie` header sent by the visitor is dropped.
- The jar treats the target as `https`, so `Secure` cookies work against
  `http://localhost`. The `Domain` attribute is dropped: every cookie belongs
  to the target alone.
- Bounded, because the visitor is untrusted: idle jars expire after 24 hours,
  and at most 64 are kept, dropping the least recently used that has no live
  connection.
- Always on, no flag. Without it those cookies are simply lost.

### Cross-site requests
The jar cannot see `SameSite`, so another website could post a form into the
visitor's signed-in session. The Service Worker refuses (403) any navigation
other than GET/HEAD whose referrer is not our own origin. Consequences to
document: a site that sends `Referrer-Policy: no-referrer` cannot post forms,
and `SameSite=Strict` behaves like `Lax`.

### Root deploy
- The app shell moves under `_peerpages/` (connect page, assets, `ws-shim.js`).
  Only `sw.js` stays at the scope root, since its location sets its scope.
- `favicon.ico` goes to the shared site.
- The site is also published at the root of a GitHub organization used for
  nothing else, from a small repository there that builds this one with base
  `/`. The owner creates the organization. The current project page stays.
- The agent prints that address through the existing `--app-url`; the default
  does not change.

### Documents
Protocol definition and shared vectors first (`protocol/signaling.md`), then
`docs/SECURITY.md`, `docs/BRIEF.md` section 8 and the README's limits.

## Done when

- Go and TypeScript both pass the new shared vectors for `vid`.
- An end-to-end test signs in to a test site, posts a protected form, opens a
  WebSocket that requires the cookie, drops the tunnel, refreshes the connect
  tab, and is still signed in; a second visitor is not.
- An end-to-end test serves a site that has its own `/assets/` and `/connect/`
  at the root.
- A cross-site form post is refused.
- By hand: The Blazor app at `http://localhost:30082` signs in with a
  fixture account and holds a conversation through the tunnel.

## Left to the builder

Package names, where the jar store lives, and test layout.
