import { describe, expect, it } from "vitest";

import { keepReferrer, prefixLocation, route, sitePrefix, validSiteId } from "./sites";

const ORIGIN = "https://example.com";
const ID = "0123456789abcdef";

describe("validSiteId", () => {
  it("accepts exactly 16 lowercase hex characters", () => {
    expect(validSiteId(ID)).toBe(true);
    for (const bad of ["", ID.slice(1), `${ID}0`, ID.toUpperCase(), "0123456789abcdeg"]) {
      expect(validSiteId(bad), bad).toBe(false);
    }
  });
});

describe.each(["/", "/PeerPages/"])("route with the scope %s", (scope) => {
  const prefix = sitePrefix(scope, ID);
  const at = (path: string) => ORIGIN + path;
  const ask = (
    path: string,
    o: { mode?: string; referrer?: string; clientUrl?: string | null } = {},
  ) =>
    route(
      {
        url: at(path),
        mode: o.mode ?? "no-cors",
        referrer: o.referrer ?? "",
        clientUrl: o.clientUrl ?? null,
      },
      scope,
    );

  it("puts the site under the app shell's directory", () => {
    expect(prefix).toBe(`${scope}_peerpages/s/${ID}/`);
  });

  it("strips the prefix", () => {
    expect(ask(`${prefix}a/b?q=1`)).toEqual({ kind: "site", id: ID, path: "/a/b?q=1" });
    expect(ask(prefix)).toEqual({ kind: "site", id: ID, path: "/" });
  });

  it("adds the last slash, or relative links would lose the id", () => {
    expect(ask(prefix.slice(0, -1), { mode: "navigate" })).toEqual({
      kind: "redirect",
      to: prefix,
    });
  });

  it("does not guess when the id is not valid", () => {
    expect(ask(`${scope}_peerpages/s/XYZ/a`)).toEqual({ kind: "unknown" });
    expect(ask(`${scope}_peerpages/s/`)).toEqual({ kind: "unknown" });
  });

  it("sends a subresource to the site of its page", () => {
    const site = { kind: "site", id: ID, path: "/style.css" };
    expect(ask(`${scope}style.css`, { clientUrl: at(`${prefix}page`) })).toEqual(site);
    expect(
      ask(`${scope}style.css`, { clientUrl: "about:srcdoc", referrer: at(`${prefix}page`) }),
    ).toEqual(site);
  });

  it("brings a navigation back under the prefix", () => {
    expect(ask(`${scope}about?q=1`, { mode: "navigate", referrer: at(`${prefix}page`) })).toEqual({
      kind: "redirect",
      to: `${prefix}about?q=1`,
    });
  });

  it("leaves the rest to the root site", () => {
    expect(ask(`${scope}about`, { mode: "navigate" })).toEqual({ kind: "root", path: "/about" });
    expect(ask(`${scope}style.css`, { clientUrl: at(scope) })).toEqual({
      kind: "root",
      path: "/style.css",
    });
  });

  // The agent prints this address. Without the exception, whichever site
  // holds the root would answer it.
  describe("a link the agent printed", () => {
    const npub = `npub1${"q".repeat(58)}`;
    const connect = `${scope}_peerpages/connect/`;

    it("opens the connect screen", () => {
      for (const hash of [`#${npub}`, `#${npub}/shop`, `#${npub}:a/b`]) {
        expect(ask(scope + hash, { mode: "navigate" }), hash).toEqual({
          kind: "redirect",
          to: connect,
        });
      }
      expect(ask(`${scope}?relay=x#${npub}`, { mode: "navigate" })).toEqual({
        kind: "redirect",
        to: `${connect}?relay=x`,
      });
      expect(ask(`${scope}#${npub}`, { mode: "navigate", referrer: at(`${prefix}page`) })).toEqual({
        kind: "redirect",
        to: connect,
      });
    });

    it("leaves every other fragment to the site", () => {
      for (const path of ["#top", "#npub1", `#${npub}q`, `page#${npub}`]) {
        expect(ask(scope + path, { mode: "navigate" }).kind, path).toBe("root");
      }
    });
  });

  it("does not trust the path of another origin", () => {
    expect(ask(scope, { mode: "navigate", referrer: `https://evil.example${prefix}` })).toEqual({
      kind: "root",
      path: "/",
    });
  });
});

describe("prefixLocation", () => {
  const prefix = sitePrefix("/", ID);

  it("prefixes a root-absolute address", () => {
    expect(prefixLocation("/login?x=1", prefix)).toBe(`${prefix}login?x=1`);
  });

  it("leaves every other address alone", () => {
    for (const value of ["//host/x", "https://host/x", "next", ""]) {
      expect(prefixLocation(value, prefix)).toBe(value);
    }
  });
});

describe("keepReferrer", () => {
  it("replaces a policy that hides the path from our own origin", () => {
    for (const p of ["no-referrer", "origin", "strict-origin", "unsafe-url, no-referrer"]) {
      expect(keepReferrer(p), p).toBe("same-origin");
    }
  });

  it("leaves the others alone", () => {
    for (const p of [
      "strict-origin-when-cross-origin",
      "same-origin",
      "no-referrer, same-origin",
      null,
    ]) {
      expect(keepReferrer(p), String(p)).toBe(p);
    }
  });

  it("skips a value it does not know, as browsers do", () => {
    expect(keepReferrer("no-referrer, something-new")).toBe("same-origin");
  });
});
