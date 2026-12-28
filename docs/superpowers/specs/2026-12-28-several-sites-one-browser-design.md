# Several sites open in one browser

Status: approved on 2026-12-28.

## Why

One agent can share several sites, but one browser can use only one at a time:
every site opens at the same address and the Service Worker remembers a single
tunnel, so the last one connected takes over. The owner wants several sites
open side by side.

## Goals

1. Two or more sites, from one agent or several, work at once in one browser.
2. Closing or reconnecting one does not affect the others.
3. A request from one site is not answered by another; the exceptions are
   listed under Limits.
4. Shared links do not change, and a single site keeps its root address.

## Non-goals

- Isolating the sites from each other. They share an origin, so they share
  `localStorage` and can read each other's pages. Sites that do not trust each
  other need separate domains.
- Keeping one target of an agent secret from visitors to another.
- Fixing links that leave the scope on `github.io/PeerPages/`.
- Firefox and Safari verification.

## Approaches

| | Trade-off |
|---|---|
| **A path per site (chosen by the owner)** | Works on the current deployment. Root-absolute links and client-side routers need help. |
| Bind each browser tab to a site | The address stays clean, but a refresh or a typed address does not say which site is meant. |
| A domain per site | Real isolation and no path problems, but DNS and a deployment for each site. |

## Design

### Addresses
- Each connect tab creates a random id and keeps it in `sessionStorage`, so it
  survives a refresh. It only routes; it is separate from the visitor id, which
  is a credential and must never be in a URL.
- The first open tunnel gets the scope root, as today. Each further tunnel gets
  `_peerpages/s/<id>/`. An address never changes while its tunnel lives.
- When the root's tunnel closes, open sites keep their addresses and the next
  new tunnel gets the root. A reconnecting tunnel keeps its claim.
- The Service Worker decides and tells the connect tab, which uses the answer
  for its "open the site" link.

### Service Worker
- One entry per site replaces the single tunnel: client, last seen, reconnect
  deadline and waiting requests.
- The worker can be killed at any time, so the connect tab holds the truth: a
  probe reply also carries the id and whether the tab holds the root. The
  worker probes every tab before it hands out the root.
- A request is routed by the first rule that matches:
  1. Its path is under `_peerpages/s/<id>/`: that site, prefix stripped.
  2. It is a subresource of a page under a site's prefix: that site.
  3. It is a navigation whose referrer is under a site's prefix: a 307 to the
     same path under that prefix, which keeps a form's method and body.
  4. Otherwise: the root site.
- An unknown or closed id never falls back to another site. A navigation goes
  to the connect screen, anything else gets a 503.
- The cross-site form check still runs first.

### Changes to responses, for prefixed sites only
- A `Location` starting with a single `/` gets the prefix.
- A `Referrer-Policy` that hides the path from our own origin becomes
  `same-origin`; rule 3 needs the path.
- `<base href="/">` becomes the site's prefix. Blazor and similar routers take
  their root from this tag. It is the only markup rewritten: the earlier
  decision against rewriting paths inside pages stands.

### WebSockets
The shim does not change. The worker routes its request by the page that sent
it and strips the prefix.

### Agent and protocol
No change expected.

## Limits to document

- A client-side router that expects `/` and does not read `<base>` shows its
  "not found" page under a prefix. Opening that site first gives it the root.
- A page that hides its referrer with a `<meta>` tag or a link attribute sends
  root-absolute navigations to the root site.
- A web worker loaded from a root-absolute address belongs to the root site.

## Risks to check first

A throwaway test, before the real work, in Chromium:
1. A page's client URL in the worker stays its original one after `pushState`.
2. A form posted to a root-absolute address keeps its body through the 307.
3. A Blazor Server app works with its `<base>` rewritten.

If one fails, this design comes back for a decision.

Checked on 2026-12-28 in Chromium 156: all three hold. Two notes. After
`pushState` the referrer does follow the new address, so a router that leaves
the prefix also loses its navigations, which is the first limit above. And an
early version of the Blazor check stuck on its first link click in three runs;
the cause was not found, but 84 later loads, half with the prefix and half
without, did not stick once.

## Done when

- Unit tests cover the routing rules, root assignment and the three rewrites.
- End-to-end, with two sites open at once: each shows its own pages, assets,
  redirects and forms; each keeps its own sign-in and WebSocket; closing or
  dropping one leaves the other working; both survive a refresh of their
  connect tabs and a restart of the worker.
- The existing suites pass, with a single site still at the root.
- `docs/BRIEF.md`, the README limits, `docs/SECURITY.md` and
  `docs/MANUAL-TEST.md` describe the new behaviour. The last one already
  claims that two tabs work side by side.

## Left to the builder

Message names, id length, file layout and test layout.
