/**
 * Addresses of the shared sites, and which site a request belongs to.
 *
 * All sites of a browser share one origin and one Service Worker. The first
 * one is served at the scope root, each further one under
 * `_peerpages/s/<id>/`. A page under a prefix still asks for `/style.css`
 * or links to `/about`, so the page that made the request counts too.
 *
 * Imported by both the app (DOM) and the SW (WebWorker), so it uses no
 * environment-specific types.
 */

import { connectPath, SITES_DIR } from "./base";

/** A peer-id as the agent prints it, with a target or a secret after it. */
const VISITOR_LINK = /^#npub1[02-9ac-hj-np-z]{58}(?=$|[/:])/;

const SITE_ID = /^[0-9a-f]{16}$/;

export function validSiteId(id: string): boolean {
  return SITE_ID.test(id);
}

/** `sitePrefix("/PeerPages/", id)` -> "/PeerPages/_peerpages/s/<id>/". */
export function sitePrefix(scope: string, id: string): string {
  return `${scope}${SITES_DIR}${id}/`;
}

/** `path` is what the local server is asked for: "/" first, query included. */
export type Route =
  | { readonly kind: "site"; readonly id: string; readonly path: string }
  | { readonly kind: "redirect"; readonly to: string }
  | { readonly kind: "root"; readonly path: string }
  /** An address of ours that names no site. Never answered by another one. */
  | { readonly kind: "unknown" };

export interface RoutedRequest {
  /** Absolute, and inside the scope. */
  readonly url: string;
  readonly mode: string;
  readonly referrer: string;
  /** The address the requesting page was loaded from, when there is one. */
  readonly clientUrl: string | null;
}

export function route(req: RoutedRequest, scope: string): Route {
  const url = new URL(req.url);
  const rest = url.pathname.slice(scope.length);
  const navigation = req.mode === "navigate";

  if (rest.startsWith(SITES_DIR)) {
    const [id = "", ...segments] = rest.slice(SITES_DIR.length).split("/");
    if (!validSiteId(id)) return { kind: "unknown" };
    if (segments.length === 0 && navigation) {
      return { kind: "redirect", to: sitePrefix(scope, id) + url.search };
    }
    return { kind: "site", id, path: `/${segments.join("/")}${url.search}` };
  }

  // A link to a shared site is the scope root plus a fragment. While another
  // site holds the root, that site would answer it. The browser carries the
  // fragment over the redirect, so the secret in it stays out of `to`.
  // In a tab already showing the root site this never runs: only the
  // fragment changes there, and the browser sends no request.
  if (navigation && rest === "" && VISITOR_LINK.test(url.hash)) {
    return { kind: "redirect", to: connectPath(scope) + url.search };
  }

  // A navigation's client is the page being left, or nothing at all,
  // depending on the browser; the referrer is reliable.
  const id =
    (navigation ? null : siteOf(req.clientUrl, url.origin, scope)) ??
    siteOf(req.referrer, url.origin, scope);

  if (id === null) return { kind: "root", path: `/${rest}${url.search}` };
  // The page has to end up under the prefix, or the site's next request
  // would no longer say whose it is.
  if (navigation) return { kind: "redirect", to: sitePrefix(scope, id) + rest + url.search };
  return { kind: "site", id, path: `/${rest}${url.search}` };
}

/** The site whose prefix this address is under. */
function siteOf(address: string | null, origin: string, scope: string): string | null {
  if (!address) return null;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const base = scope + SITES_DIR;
  if (url.origin !== origin || !url.pathname.startsWith(base)) return null;
  const id = url.pathname.slice(base.length).split("/", 1)[0] ?? "";
  return validSiteId(id) ? id : null;
}

/** Keeps a redirect to `/login` on the site it came from. */
export function prefixLocation(value: string, prefix: string): string {
  if (!value.startsWith("/") || value.startsWith("//")) return value;
  return prefix + value.slice(1);
}

const REFERRER_POLICIES = new Set([
  "no-referrer",
  "no-referrer-when-downgrade",
  "origin",
  "origin-when-cross-origin",
  "same-origin",
  "strict-origin",
  "strict-origin-when-cross-origin",
  "unsafe-url",
]);

const HIDES_PATH = new Set(["no-referrer", "origin", "strict-origin"]);

/**
 * Makes sure our own origin still sees the path in the referrer, which
 * `route` needs. Other origins see nothing, as strict as any value replaced.
 */
export function keepReferrer(policy: string | null): string | null {
  if (policy === null) return null;
  const known = policy
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => REFERRER_POLICIES.has(p));
  return HIDES_PATH.has(known.at(-1) ?? "") ? "same-origin" : policy;
}
