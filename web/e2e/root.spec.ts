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
