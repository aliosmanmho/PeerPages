import { beforeEach, describe, expect, it } from "vitest";

import { RECONNECT_WINDOW_MS } from "./bridge";
import { type ProbeResult, SiteRegistry, TUNNEL_TRUST_MS } from "./site-registry";

const A = "aaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbb";
const C = "cccccccccccccccc";

/** The open connect tabs, as a probe would see them. */
let tabs: Map<string, ProbeResult>;
let now: number;

function tab(clientId: string, siteId: string, claim: ProbeResult["claim"], hasTunnel = true) {
  tabs.set(clientId, { clientId, siteId, claim, hasTunnel });
}

function registry(): SiteRegistry {
  return new SiteRegistry({
    alive: async (id) => tabs.has(id),
    probe: async (id) => tabs.get(id) ?? null,
    probeAll: async () => [...tabs.values()],
    now: () => now,
  });
}

/** What a connect tab does: it shows up, asks, and remembers the answer. */
async function connect(r: SiteRegistry, clientId: string, siteId: string) {
  tab(clientId, siteId, tabs.get(clientId)?.claim ?? null);
  const claim = await r.ready(clientId, siteId, tabs.get(clientId)?.claim ?? null);
  tab(clientId, siteId, claim);
  return claim;
}

function close(r: SiteRegistry, clientId: string) {
  const siteId = tabs.get(clientId)?.siteId ?? "";
  tabs.delete(clientId);
  r.gone(clientId, siteId);
}

beforeEach(() => {
  tabs = new Map();
  now = 1_000_000;
});

describe("SiteRegistry", () => {
  it("gives the first site the root and the second a prefix", async () => {
    const r = registry();
    expect(await Promise.all([connect(r, "a", A), connect(r, "b", B)])).toEqual(["root", "prefix"]);
    expect(await r.find("root")).toBe("a");
    expect(await r.find(A)).toBe("a");
    expect(await r.find(B)).toBe("b");
  });

  it("keeps a claim across a reconnect", async () => {
    const r = registry();
    await connect(r, "a", A);
    await connect(r, "b", B);
    r.reconnecting("a", A, "root");
    r.reconnecting("b", B, "prefix");
    expect(await connect(r, "b", B)).toBe("prefix");
    expect(await connect(r, "a", A)).toBe("root");
  });

  it("frees the root when its site is gone", async () => {
    const r = registry();
    await connect(r, "a", A);
    await connect(r, "b", B);
    close(r, "a");
    expect(await r.find("root")).toBeNull();
    expect(await connect(r, "b", B)).toBe("prefix");
    expect(await connect(r, "c", C)).toBe("root");
    expect(await r.find("root")).toBe("c");
  });

  it("frees the root when its tab died without a word", async () => {
    const r = registry();
    await connect(r, "a", A);
    tabs.delete("a");
    expect(await r.find("root")).toBeNull();
    expect(await connect(r, "b", B)).toBe("root");
    expect(await r.find("root")).toBe("b");
  });

  it("learns the claims from the tabs after a restart", async () => {
    tab("a", A, "root");
    tab("b", B, "prefix");
    const r = registry();
    expect(await r.find("root")).toBe("a");
    expect(await r.find(B)).toBe("b");
    expect(await connect(r, "c", C)).toBe("prefix");
  });

  it("does not give away a root that is reconnecting", async () => {
    tab("a", A, "root", false);
    const r = registry();
    expect(await connect(r, "b", B)).toBe("prefix");
    expect(await r.find("root")).toBeNull();
  });

  // A busy tab, or a page from before the change, which does not say that it
  // holds the root while it reconnects.
  it("does not give away the root of a tab that is alive but silent", async () => {
    const r = registry();
    await connect(r, "a", A);
    tab("a", A, null, false);
    expect(await connect(r, "b", B)).toBe("prefix");
    expect(await r.find(B)).toBe("b");
  });

  it("keeps the original when a duplicated tab closes", async () => {
    const r = registry();
    await connect(r, "a", A);
    tab("copy", A, "root");
    expect(await connect(r, "copy", A)).toBe("root");
    expect(await r.find("root")).toBe("copy");
    close(r, "copy");
    expect(await r.find("root")).toBe("a");
  });

  it("ignores a late message from an old client", async () => {
    const r = registry();
    await connect(r, "old", A);
    tabs.delete("old");
    tab("new", A, "root");
    await connect(r, "new", A);
    r.gone("old", A);
    r.reconnecting("old", A, "root");
    expect(await r.find(A)).toBe("new");
    expect(r.isReconnecting(A)).toBe(false);
  });

  it("leaves the root to a page from before the change", async () => {
    tab("old", "", "root");
    const r = registry();
    expect(await r.find("root")).toBe("old");
    expect(await connect(r, "b", B)).toBe("prefix");
  });

  it("probes again once the trust runs out", async () => {
    const r = registry();
    await connect(r, "a", A);
    tab("a", A, "root", false);
    expect(await r.find("root")).toBe("a");
    now += TUNNEL_TRUST_MS;
    expect(await r.find("root")).toBeNull();
  });

  it("releases the waiters of one site only", async () => {
    const r = registry();
    await connect(r, "a", A);
    await connect(r, "b", B);
    r.reconnecting("a", A, "root");
    r.reconnecting("b", B, "prefix");
    const released: string[] = [];
    const waits = [
      r.waitFor("root", 60).then(() => released.push("root")),
      r.waitFor(B, 60).then(() => released.push("b")),
    ];
    await connect(r, "a", A);
    await Promise.resolve();
    expect(released).toEqual(["root"]);
    await Promise.all(waits);
    expect(released).toEqual(["root", "b"]);
  });

  it("stops waiting for a site that gave up", async () => {
    const r = registry();
    await connect(r, "a", A);
    expect(r.isReconnecting("root")).toBe(false);
    r.reconnecting("a", A, "root");
    expect(r.isReconnecting("root")).toBe(true);
    expect(r.isReconnecting(A)).toBe(true);
    now += RECONNECT_WINDOW_MS;
    expect(r.isReconnecting("root")).toBe(false);
  });

  it("does not find an unknown site", async () => {
    const r = registry();
    await connect(r, "a", A);
    expect(await r.find(C)).toBeNull();
    expect(r.isReconnecting(C)).toBe(false);
  });
});
