import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";

import { startTestSite, type TestSite } from "./fixtures/agent";
import { type FakeRelay, type NostrAgent, startFakeRelay, startNostrAgent } from "./fixtures/nostr";

/**
 * Signing in to an ordinary app through the tunnel.
 *
 * The browser ignores Set-Cookie on a response a Service Worker made, so
 * the agent keeps the cookies, one jar per visitor. What is checked here is
 * the visitor's side of that: signed in, still signed in after the tunnel
 * dropped, and nobody else signed in with them.
 */

const ORIGIN = "http://localhost:4174";
const CONNECT = `${ORIGIN}/_peerpages/connect/`;
const LOGIN = `${ORIGIN}/account/login`;
const ME = `${ORIGIN}/account/me`;

let site: TestSite;
let relay: FakeRelay;
let agent: NostrAgent;

// An agent per test: one of them restarts it.
test.beforeEach(async () => {
  [site, relay] = await Promise.all([startTestSite(), startFakeRelay()]);
  agent = await startNostrAgent({
    targetURL: site.url,
    relayURLs: [relay.url],
    appURL: `${ORIGIN}/`,
    extraArgs: ["--inject-ws-shim"],
  });
});

test.afterEach(() => {
  agent?.stop();
  relay?.stop();
  site?.stop();
});

async function openTunnel(context: BrowserContext): Promise<Page> {
  const owner = await context.newPage();
  const hash = agent.visitorURL.slice(agent.visitorURL.indexOf("#"));
  await owner.goto(`${CONNECT}?relay=${encodeURIComponent(relay.url)}${hash}`);
  await expectTunnelOpen(owner);
  return owner;
}

async function expectTunnelOpen(owner: Page): Promise<void> {
  await owner.waitForFunction(() => window.__peerpages?.hasTunnel() === true, null, {
    timeout: 20_000,
  });
}

async function expectReconnected(owner: Page): Promise<void> {
  await owner.waitForFunction(() => (window.__peerpages?.reconnects() ?? 0) > 0, null, {
    timeout: 45_000,
  });
  await expectTunnelOpen(owner);
}

async function signIn(tab: Page, name: string): Promise<void> {
  await tab.goto(LOGIN);
  await tab.fill('input[name="name"]', name);
  await tab.click("#sign-in");
  await expect(tab).toHaveURL(ME);
  await expect(tab.locator("#who")).toHaveText(name);
}

async function expectSignedIn(tab: Page, name: string): Promise<void> {
  await tab.goto(ME);
  await expect(tab.locator("#who")).toHaveText(name);
}

async function expectSignedOut(tab: Page): Promise<void> {
  await tab.goto(ME);
  await expect(tab).toHaveURL(LOGIN);
}

test("a visitor signs in, and so does their WebSocket", async ({ context }) => {
  const owner = await openTunnel(context);
  // Through the link a visitor clicks: a tab opened with an opener would
  // get a copy of the connect tab's sessionStorage.
  const [tab] = await Promise.all([context.waitForEvent("page"), owner.click("#link-site")]);
  await signIn(tab, "ada");

  const said = await tab.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`ws://${location.host}/account/ws`);
        ws.onmessage = (ev) => resolve(String(ev.data));
        ws.onclose = (ev) => reject(new Error(`closed: ${ev.code} ${ev.reason}`));
      }),
  );
  expect(said).toBe("ada");

  // Neither the cookies nor the id they are kept under are in the site's
  // reach.
  expect(await tab.evaluate(() => document.cookie)).toBe("");
  expect(await tab.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
  expect(await owner.evaluate(() => Object.keys(sessionStorage).length)).toBe(1);
});

test("a dropped tunnel and a refreshed connect tab keep the sign-in", async ({ context }) => {
  const owner = await openTunnel(context);
  const tab = await context.newPage();
  await signIn(tab, "ada");

  await owner.evaluate(() => window.__peerpages?.dropPeer());
  await expectReconnected(owner);
  await expectSignedIn(tab, "ada");

  await owner.reload();
  await expectTunnelOpen(owner);
  await expectSignedIn(tab, "ada");
});

test("another visitor is not signed in", async ({ context, browser }) => {
  await openTunnel(context);
  await signIn(await context.newPage(), "ada");

  const other = await browser.newContext();
  try {
    await openTunnel(other);
    await expectSignedOut(await other.newPage());
  } finally {
    await other.close();
  }
});

test("signing out signs out", async ({ context }) => {
  await openTunnel(context);
  const tab = await context.newPage();
  await signIn(tab, "ada");
  await tab.click("#sign-out");
  await expect(tab).toHaveURL(LOGIN);
  await expectSignedOut(tab);
});

test("an agent restart signs out, and signing in again works", async ({ context }) => {
  const owner = await openTunnel(context);
  const tab = await context.newPage();
  await signIn(tab, "ada");

  await agent.restart();
  await expectReconnected(owner);
  await expectSignedOut(tab);
  await signIn(tab, "ada");
});

// With the jar in the agent the browser no longer applies SameSite, so the
// Service Worker has to.
test("another website cannot send a form as the visitor", async ({ context }) => {
  await openTunnel(context);
  const tab = await context.newPage();
  await signIn(tab, "ada");

  const evil = await serveForm(`${ORIGIN}/account/logout`);
  try {
    const attacker = await context.newPage();
    await attacker.goto(`http://127.0.0.1:${(evil.address() as AddressInfo).port}/`);
    const [response] = await Promise.all([
      attacker.waitForResponse(`${ORIGIN}/account/logout`),
      attacker.click("button"),
    ]);
    expect(response.status()).toBe(403);
    await expect(attacker.locator("body")).toContainText("refused a form sent from another site");
  } finally {
    evil.close();
  }
  await expectSignedIn(tab, "ada");
});

function serveForm(action: string): Promise<Server> {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<form method="post" action="${action}"><button>Win a prize</button></form>`);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}
