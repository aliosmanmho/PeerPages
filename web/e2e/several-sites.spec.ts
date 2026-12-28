import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";

import { startTestSite, type TestSite } from "./fixtures/agent";
import { type FakeRelay, type NostrAgent, startFakeRelay, startNostrAgent } from "./fixtures/nostr";

/**
 * Several sites open in ONE browser.
 *
 * They share an origin and a Service Worker. The first is served at the
 * scope root, the next under its own prefix, and neither may answer for the
 * other. At the root deploy, where root-absolute links stay in the scope.
 */

const ORIGIN = "http://localhost:4174";
const CONNECT = `${ORIGIN}/_peerpages/connect/`;
const PREFIX = /^http:\/\/localhost:4174\/_peerpages\/s\/[0-9a-f]{16}\//;

let site: TestSite;
let other: TestSite;
let relay: FakeRelay;
let shop: { url: string; stop: () => void };
/** Shares `site` as "default" and `shop` as "shop". */
let agent: NostrAgent;
/** Shares `other`. */
let secondAgent: NostrAgent;

/** A small site whose every address is root-absolute. */
async function startShop(): Promise<{ url: string; stop: () => void }> {
  const server: Server = createServer((req, res) => {
    const html = (body: string) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      // The strictest policy: without help, a link would not say whose it is.
      res.setHeader("referrer-policy", "no-referrer");
      res.end(
        `<!doctype html><html><head><base href="/"><link rel="stylesheet" href="/shop.css"></head><body>${body}</body></html>`,
      );
    };
    switch (req.url) {
      case "/":
        return html(
          '<h1 id="title">SHOP</h1><a id="about" href="/about">about</a><a id="old" href="/old">old</a><a id="relative" href="about">relative</a>',
        );
      case "/about":
        return html('<h1 id="title">SHOP ABOUT</h1>');
      case "/old":
        res.writeHead(302, { location: "/about" });
        return res.end();
      case "/who":
        return res.end("shop");
      case "/shop.css":
        res.setHeader("content-type", "text/css");
        return res.end("#title { color: rgb(1, 2, 3); }");
      default:
        res.statusCode = 404;
        return res.end("not in the shop");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: () => server.close(),
  };
}

test.beforeAll(async () => {
  [site, other, relay, shop] = await Promise.all([
    startTestSite(),
    startTestSite(),
    startFakeRelay(),
    startShop(),
  ]);
  const common = {
    relayURLs: [relay.url],
    appURL: `${ORIGIN}/`,
    // The sessions of an earlier test linger, and each site takes one.
    extraArgs: ["--inject-ws-shim", "--max-sessions", "64"],
  };
  [agent, secondAgent] = await Promise.all([
    startNostrAgent({ ...common, targetURL: site.url, extraTargets: { shop: shop.url } }),
    startNostrAgent({ ...common, targetURL: other.url }),
  ]);
});

test.afterAll(() => {
  agent?.stop();
  secondAgent?.stop();
  relay?.stop();
  shop?.stop();
  other?.stop();
  site?.stop();
});

async function openTunnel(context: BrowserContext, visitorURL: string): Promise<Page> {
  const owner = await context.newPage();
  const hash = visitorURL.slice(visitorURL.indexOf("#"));
  await owner.goto(`${CONNECT}?relay=${encodeURIComponent(relay.url)}${hash}`);
  await expectTunnelOpen(owner);
  return owner;
}

async function expectTunnelOpen(owner: Page): Promise<void> {
  await owner.waitForFunction(() => window.__peerpages?.hasTunnel() === true, null, {
    timeout: 20_000,
  });
}

/** The address as the agent printed it, but through the test's relay. */
function printed(visitorURL: string): string {
  return visitorURL.replace("#", `?relay=${encodeURIComponent(relay.url)}#`);
}

/** Opens the site the way a visitor does. */
async function openSite(context: BrowserContext, owner: Page): Promise<Page> {
  const [tab] = await Promise.all([context.waitForEvent("page"), owner.click("#link-site")]);
  await tab.waitForLoadState();
  return tab;
}

/** The test site at the root, the shop beside it. */
async function openSiteAndShop(context: BrowserContext) {
  const siteOwner = await openTunnel(context, agent.urls.default ?? "");
  const siteTab = await openSite(context, siteOwner);
  const shopOwner = await openTunnel(context, agent.urls.shop ?? "");
  const shopTab = await openSite(context, shopOwner);
  return { siteOwner, siteTab, shopOwner, shopTab };
}

const title = (tab: Page) => tab.locator("#title");

async function signIn(tab: Page, name: string): Promise<void> {
  // Root-absolute, as an app's own link would be.
  await tab.evaluate(() => {
    const a = document.createElement("a");
    a.href = "/account/login";
    document.body.append(a);
    a.click();
  });
  await tab.fill('input[name="name"]', name);
  await tab.click("#sign-in");
  await expect(tab.locator("#who")).toHaveText(name);
}

function openAccountSocket(tab: Page): Promise<string> {
  return tab.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://${location.host}/account/ws`);
        ws.onmessage = (ev) => resolve(String(ev.data));
        ws.onclose = (ev) => resolve(`closed: ${ev.code} ${ev.reason}`);
      }),
  );
}

test("two sites open side by side", async ({ context }) => {
  const { siteTab, shopTab } = await openSiteAndShop(context);

  expect(siteTab.url()).toBe(`${ORIGIN}/`);
  expect(shopTab.url()).toMatch(PREFIX);

  for (let i = 0; i < 2; i++) {
    await expect(title(siteTab)).toHaveText("PeerPages test site");
    await expect(title(shopTab)).toHaveText("SHOP");
    // The root-absolute stylesheet.
    await expect(title(shopTab)).toHaveCSS("color", "rgb(1, 2, 3)");
    const who = () => fetch("/who").then((r) => r.text());
    expect(await shopTab.evaluate(who)).toBe("shop");
    expect(await siteTab.evaluate(who)).not.toBe("shop");
    await Promise.all([siteTab.reload(), shopTab.reload()]);
  }
});

test("links and redirects stay on their site", async ({ context }) => {
  const { shopTab } = await openSiteAndShop(context);
  const home = shopTab.url();

  for (const link of ["#about", "#old", "#relative"]) {
    await shopTab.goto(home);
    await shopTab.click(link);
    await expect(title(shopTab), link).toHaveText("SHOP ABOUT");
    expect(shopTab.url(), link).toBe(`${home}about`);
  }
});

test("each site keeps its own sign-in", async ({ context }) => {
  const firstTab = await openSite(context, await openTunnel(context, agent.urls.default ?? ""));
  const secondTab = await openSite(context, await openTunnel(context, secondAgent.visitorURL));

  await signIn(firstTab, "ada");
  await signIn(secondTab, "grace");
  expect(firstTab.url()).toBe(`${ORIGIN}/account/me`);
  expect(secondTab.url()).toMatch(PREFIX);

  for (const [tab, name] of [
    [firstTab, "ada"],
    [secondTab, "grace"],
  ] as const) {
    await tab.reload();
    await expect(tab.locator("#who")).toHaveText(name);
    expect(await openAccountSocket(tab)).toBe(name);
  }
});

test("closing one leaves the other", async ({ context }) => {
  const { siteOwner, siteTab, shopTab } = await openSiteAndShop(context);
  await siteOwner.close();

  await shopTab.reload();
  await expect(title(shopTab)).toHaveText("SHOP");
  // Not the shop: that would be somebody else's page under this address.
  await siteTab.goto(`${ORIGIN}/`);
  await expect(siteTab).toHaveURL(CONNECT);
});

test("a closed site's address does not open another one", async ({ context }) => {
  const { shopOwner, shopTab } = await openSiteAndShop(context);
  const status = () => fetch("/who").then((r) => r.status);
  await shopOwner.close();

  expect(await shopTab.evaluate(status)).toBe(503);
  await shopTab.reload();
  await expect(shopTab).toHaveURL(CONNECT);
});

test("dropping one leaves the other", async ({ context }) => {
  const { siteTab, shopOwner, shopTab } = await openSiteAndShop(context);
  const home = shopTab.url();

  await shopOwner.evaluate(() => window.__peerpages?.dropPeer());
  await siteTab.reload();
  await expect(title(siteTab)).toHaveText("PeerPages test site");

  await shopOwner.waitForFunction(() => (window.__peerpages?.reconnects() ?? 0) > 0, null, {
    timeout: 45_000,
  });
  await expectTunnelOpen(shopOwner);
  await shopTab.reload();
  await expect(title(shopTab)).toHaveText("SHOP");
  expect(shopTab.url()).toBe(home);
});

test("a refreshed connect tab keeps its site's address", async ({ context }) => {
  const { siteOwner, siteTab, shopOwner, shopTab } = await openSiteAndShop(context);
  const home = shopTab.url();

  for (const owner of [siteOwner, shopOwner]) {
    await owner.reload();
    await expectTunnelOpen(owner);
  }
  await expect(siteOwner.locator("#link-site")).toHaveAttribute("href", "/");
  await expect(shopOwner.locator("#link-site")).toHaveAttribute("href", new URL(home).pathname);

  await Promise.all([siteTab.reload(), shopTab.reload()]);
  await expect(title(siteTab)).toHaveText("PeerPages test site");
  await expect(title(shopTab)).toHaveText("SHOP");
  expect(shopTab.url()).toBe(home);
});

test("a restarted worker still finds both", async ({ context }) => {
  const { siteTab, shopTab } = await openSiteAndShop(context);

  const cdp = await context.newCDPSession(siteTab);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");

  await Promise.all([siteTab.reload(), shopTab.reload()]);
  await expect(title(siteTab)).toHaveText("PeerPages test site");
  await expect(title(shopTab)).toHaveText("SHOP");
});

test("another website cannot post to a prefixed site", async ({ context }) => {
  const { shopTab } = await openSiteAndShop(context);
  const target = `${shopTab.url()}about`;

  const evil = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<form method="post" action="${target}"><button>Win a prize</button></form>`);
  });
  await new Promise<void>((resolve) => evil.listen(0, "127.0.0.1", resolve));
  try {
    const attacker = await context.newPage();
    await attacker.goto(`http://127.0.0.1:${(evil.address() as AddressInfo).port}/`);
    const [response] = await Promise.all([
      attacker.waitForResponse(target),
      attacker.click("button"),
    ]);
    expect(response.status()).toBe(403);
  } finally {
    evil.close();
  }
});

test("the printed link opens a second site", async ({ context }) => {
  await openTunnel(context, agent.urls.default ?? "");

  const owner = await context.newPage();
  await owner.goto(printed(agent.urls.shop ?? ""));
  await expectTunnelOpen(owner);
  const tab = await openSite(context, owner);
  await expect(title(tab)).toHaveText("SHOP");
  expect(tab.url()).toMatch(PREFIX);
});

test("a connect tab reused for another link does not pass its address on", async ({ context }) => {
  const { shopOwner, shopTab } = await openSiteAndShop(context);
  const home = shopTab.url();

  await shopOwner.goto(printed(secondAgent.visitorURL));
  await expectTunnelOpen(shopOwner);
  const tab = await openSite(context, shopOwner);
  await expect(title(tab)).toHaveText("PeerPages test site");
  expect(tab.url()).not.toBe(home);

  expect(await shopTab.evaluate(() => fetch("/who").then((r) => r.status))).toBe(503);
});

test("a duplicated connect tab opens another site beside the first", async ({ context }) => {
  const siteOwner = await openTunnel(context, agent.urls.default ?? "");
  const siteTab = await openSite(context, siteOwner);

  // What duplicating a tab does to its storage.
  const stored = await siteOwner.evaluate(() => ({ ...sessionStorage }));
  const copy = await context.newPage();
  await copy.goto(CONNECT);
  await copy.evaluate((entries) => {
    for (const [k, v] of Object.entries(entries)) sessionStorage.setItem(k, String(v));
  }, stored);
  await copy.goto(printed(agent.urls.shop ?? ""));
  await expectTunnelOpen(copy);

  const shopTab = await openSite(context, copy);
  await expect(title(shopTab)).toHaveText("SHOP");
  expect(shopTab.url()).toMatch(PREFIX);
  await siteTab.reload();
  await expect(title(siteTab)).toHaveText("PeerPages test site");
});
