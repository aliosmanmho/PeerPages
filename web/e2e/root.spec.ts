import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";

import { startTestSite, type TestSite } from "./fixtures/agent";
import { type FakeRelay, type NostrAgent, startFakeRelay, startNostrAgent } from "./fixtures/nostr";

/**
 * The app shell published at the ROOT of its origin.
 *
 * That is what an app with root-absolute links needs, and it is where the
 * app shell's own paths would collide with the site's: everything ours is
 * under `_peerpages/`.
 */

const ORIGIN = "http://localhost:4174";
const CONNECT = `${ORIGIN}/_peerpages/connect/`;

let site: TestSite;
let relay: FakeRelay;
let agent: NostrAgent;

test.beforeAll(async () => {
  [site, relay] = await Promise.all([startTestSite(), startFakeRelay()]);
  agent = await startNostrAgent({
    targetURL: site.url,
    relayURLs: [relay.url],
    appURL: `${ORIGIN}/`,
  });
});

test.afterAll(() => {
  agent?.stop();
  relay?.stop();
  site?.stop();
});

async function openTunnel(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  const hash = agent.visitorURL.slice(agent.visitorURL.indexOf("#"));
  await page.goto(`${CONNECT}?relay=${encodeURIComponent(relay.url)}${hash}`);
  await expectTunnelOpen(page);
  return page;
}

async function expectTunnelOpen(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__peerpages?.hasTunnel() === true, null, {
    timeout: 60_000,
  });
}

test("the site keeps /connect/ and /assets/ for itself", async ({ context }) => {
  await openTunnel(context);
  const visitor = await context.newPage();
  await visitor.goto(`${ORIGIN}/connect/`);
  await expect(visitor.locator("#title")).toHaveText("The site's own connect page");
  // The stylesheet is root-absolute, and under a path that used to be ours.
  await expect(visitor.locator("#title")).toHaveCSS("color", "rgb(1, 2, 3)");
});

test("refreshing the connect screen reconnects", async ({ context }) => {
  const owner = await openTunnel(context);
  await owner.reload();
  await expectTunnelOpen(owner);
  const visitor = await context.newPage();
  await visitor.goto(`${ORIGIN}/`);
  await expect(visitor.locator("#title")).toHaveText("PeerPages test site");
});

test("an old connect link still arrives", async ({ page }) => {
  await page.goto(`${ORIGIN}/connect/?lang=tr#npub1broken`);
  await expect(page).toHaveURL(`${CONNECT}?lang=tr#npub1broken`);
});

/**
 * What the Service Worker did before the app shell moved: `connect/` was its
 * own, and with no tunnel every other page was sent there.
 */
const OLD_WORKER = `
  self.addEventListener("install", () => self.skipWaiting());
  self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
  self.addEventListener("fetch", (e) => {
    const path = new URL(e.request.url).pathname;
    if (path === "/connect/" || path === "/sw.js") return;
    if (e.request.mode === "navigate") e.respondWith(Response.redirect("/connect/", 302));
  });
`;

// The old worker sends the new address back to the old one. The forwarding
// page used to send it forward again, for ever.
for (const { name, updated } of [
  { name: "gets the new one", updated: true },
  // A cache in between can serve the old file for a while.
  { name: "arrives even when the old file is still served", updated: false },
]) {
  test(`a visitor with the old Service Worker ${name}`, async ({ page }) => {
    const dist = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist-root");
    const types: Record<string, string> = {
      ".html": "text/html",
      ".js": "text/javascript",
      ".css": "text/css",
    };
    let moved = false;
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const send = (type: string, body: string | Buffer) => {
        res.writeHead(200, { "content-type": type, "cache-control": "no-cache" });
        res.end(body);
      };
      if (path === "/sw.js" && !(moved && updated)) return send("text/javascript", OLD_WORKER);
      if (!moved) return send("text/html", "<p>before the move</p>");
      try {
        let file = join(dist, path);
        if (statSync(file).isDirectory()) file = join(file, "index.html");
        send(types[extname(file)] ?? "application/octet-stream", readFileSync(file));
      } catch {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((done) => server.listen(0, "localhost", done));
    const origin = `http://localhost:${(server.address() as AddressInfo).port}`;

    try {
      await page.goto(`${origin}/connect/`);
      await page.evaluate(async () => {
        const claimed = new Promise((done) =>
          navigator.serviceWorker.addEventListener("controllerchange", done, { once: true }),
        );
        await navigator.serviceWorker.register("/sw.js", { scope: "/" });
        await claimed;
      });

      moved = true;
      // "commit": with the bug the page never finishes loading.
      await page.goto(`${origin}/#npub1broken`, { waitUntil: "commit" });
      await expect(page).toHaveURL(`${origin}/_peerpages/connect/#npub1broken`, {
        timeout: 10_000,
      });
      await expect(page.locator("h1")).toHaveText("PeerPages");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
}
