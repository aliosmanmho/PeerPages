/**
 * The Service Worker's list of open sites: which tab holds each tunnel, and
 * which site is served at the scope root.
 *
 * The worker can be killed at any time, so this is only a cache. The connect
 * tabs remember their id and claim, and a probe brings both back.
 */

import { RECONNECT_WINDOW_MS, type SiteClaim } from "./bridge";

/** A site id, or the site at the scope root whoever that is. */
export type SiteKey = string | "root";

export interface ProbeResult {
  readonly clientId: string;
  /** Empty for a page from before sites had addresses. */
  readonly siteId: string;
  /** Kept while the page reconnects, dropped once it gives up. */
  readonly claim: SiteClaim | null;
  readonly hasTunnel: boolean;
}

export interface RegistryDeps {
  /** Is the tab still there? Cheap, so it is asked on every request. */
  alive(clientId: string): Promise<boolean>;
  probe(clientId: string): Promise<ProbeResult | null>;
  probeAll(): Promise<ProbeResult[]>;
  now(): number;
}

/**
 * How long a tab is trusted before it is probed again.
 *
 * Why it is needed: a tab can be ALIVE and have lost its tunnel. The page's
 * pagehide message ("tunnel gone") is BEST EFFORT: it never arrives if the
 * tab crashes, is killed, or navigates away. After this window we probe
 * again so requests are not routed into a dead tunnel.
 *
 * Detection is LAZY: no request, no check. The real time-bounded protection
 * is the idle watchdog on the agent (agent/internal/tunnel). A periodic
 * timer in a SW is unreliable: an idle worker gets killed.
 */
export const TUNNEL_TRUST_MS = 5000;

interface Entry {
  readonly clientId: string;
  readonly claim: SiteClaim;
  readonly seenAt: number;
  /**
   * The page said "I am reconnecting" and holding requests is worth it until
   * this moment (phase 4). Zero means the tunnel is up.
   */
  readonly reconnectingUntil: number;
}

export class SiteRegistry {
  readonly #deps: RegistryDeps;
  readonly #sites = new Map<string, Entry>();
  readonly #waiters = new Map<SiteKey, Set<() => void>>();
  /** Assignments run one by one, or two tabs could both take the root. */
  #assigning: Promise<unknown> = Promise.resolve();

  constructor(deps: RegistryDeps) {
    this.#deps = deps;
  }

  /** A tunnel opened. Answers where its site is served. */
  ready(clientId: string, siteId: string, claim: SiteClaim | null): Promise<SiteClaim> {
    const assigned = this.#assigning.then(async () => {
      const given =
        claim === "prefix" || (await this.#rootIsTaken(siteId)) ? "prefix" : ("root" as const);
      if (given === "root") {
        // Whoever is still listed there is gone.
        for (const [id, entry] of this.#sites) {
          if (entry.claim === "root") this.#sites.delete(id);
        }
      }
      this.#sites.set(siteId, {
        clientId,
        claim: given,
        seenAt: this.#deps.now(),
        reconnectingUntil: 0,
      });
      this.#release(siteId, given);
      return given;
    });
    this.#assigning = assigned.catch(() => {});
    return assigned;
  }

  /** The tunnel closed for good. */
  gone(clientId: string, siteId: string): void {
    const entry = this.#sites.get(siteId);
    // A late word from a refreshed tab, or from a duplicate of this one.
    if (entry?.clientId !== clientId) return;
    this.#sites.delete(siteId);
    this.#release(siteId, entry.claim);
  }

  /** The tunnel dropped, and the page is building a new one. */
  reconnecting(clientId: string, siteId: string, claim: SiteClaim | null): void {
    const entry = this.#sites.get(siteId);
    if (entry && entry.clientId !== clientId) return;
    const now = this.#deps.now();
    this.#sites.set(siteId, {
      clientId,
      claim: claim ?? entry?.claim ?? "root",
      seenAt: now,
      reconnectingUntil: now + RECONNECT_WINDOW_MS,
    });
  }

  /** The tab holding this site's open tunnel. */
  async find(site: SiteKey): Promise<string | null> {
    await this.#assigning;

    const cached = this.#lookup(site);
    if (cached && cached[1].reconnectingUntil === 0) {
      const [id, entry] = cached;
      if (await this.#deps.alive(entry.clientId)) {
        if (this.#deps.now() - entry.seenAt < TUNNEL_TRUST_MS) return entry.clientId;
        const seen = await this.#deps.probe(entry.clientId);
        if (seen?.hasTunnel && matches(seen, site)) {
          this.#remember(seen);
          return seen.clientId;
        }
      }
      // Unless it changed while we were asking.
      if (this.#sites.get(id) === entry) this.#sites.delete(id);
    }

    const found = (await this.#deps.probeAll()).find((p) => p.hasTunnel && matches(p, site));
    if (!found) return null;
    this.#remember(found);
    return found.clientId;
  }

  isReconnecting(site: SiteKey): boolean {
    const entry = this.#lookup(site)?.[1];
    return entry !== undefined && this.#deps.now() < entry.reconnectingUntil;
  }

  /**
   * Waits at most `ms` for the site's tunnel to come back.
   *
   * A fetch event keeps the worker alive while its response is pending, so
   * a timer is reliable here — the unreliability of a PERIODIC timer in a
   * SW is a different matter (an idle worker gets killed).
   */
  waitFor(site: SiteKey, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const waiters = this.#waiters.get(site) ?? new Set();
      this.#waiters.set(site, waiters);
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      waiters.add(done);
    });
  }

  async #rootIsTaken(siteId: string): Promise<boolean> {
    const tabs = await this.#deps.probeAll();
    if (tabs.some((t) => t.claim === "root" && t.siteId !== siteId)) return true;
    // A busy tab can miss the probe, and its visitors would find another
    // site at their address. A closed one is not alive.
    const holder = this.#lookup("root");
    return (
      holder !== undefined && holder[0] !== siteId && (await this.#deps.alive(holder[1].clientId))
    );
  }

  #lookup(site: SiteKey): [string, Entry] | undefined {
    if (site !== "root") {
      const entry = this.#sites.get(site);
      return entry && [site, entry];
    }
    return [...this.#sites].find(([, entry]) => entry.claim === "root");
  }

  #remember(seen: ProbeResult): void {
    this.#sites.set(seen.siteId, {
      clientId: seen.clientId,
      claim: seen.claim ?? "prefix",
      seenAt: this.#deps.now(),
      reconnectingUntil: 0,
    });
  }

  #release(siteId: string, claim: SiteClaim): void {
    for (const key of claim === "root" ? [siteId, "root"] : [siteId]) {
      for (const done of [...(this.#waiters.get(key) ?? [])]) done();
    }
  }
}

function matches(tab: ProbeResult, site: SiteKey): boolean {
  return site === "root" ? tab.claim === "root" : tab.siteId === site;
}
