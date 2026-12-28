import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { announceTunnelReady, installBridge } from "./page-bridge";
import { saveClaim, savedClaim, siteId } from "./site-id";

beforeEach(() => {
  saveClaim(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function stubServiceWorker(controller: unknown, active: unknown): void {
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller,
      ready: Promise.resolve({ active }),
      addEventListener: () => {},
    },
  });
}

/** A worker that gives every site the same answer. */
function worker(claim: "root" | "prefix") {
  return {
    postMessage: vi.fn((_msg: unknown, ports: MessagePort[]) => {
      ports[0]?.postMessage({ type: "bridge-site-assigned", claim });
    }),
  };
}

describe("announcing to the Service Worker", () => {
  it("reaches the active worker when the page has no controller", async () => {
    const active = worker("root");
    stubServiceWorker(null, active);
    installBridge(() => null);
    await Promise.resolve();

    await announceTunnelReady();
    expect(active.postMessage.mock.calls[0]?.[0]).toEqual({
      type: "bridge-tunnel-ready",
      siteId: siteId(),
      claim: null,
    });
  });

  it("prefers the controller when there is one", async () => {
    const controller = worker("root");
    const active = worker("root");
    stubServiceWorker(controller, active);
    installBridge(() => null);
    await Promise.resolve();

    await announceTunnelReady();
    expect(controller.postMessage).toHaveBeenCalledOnce();
    expect(active.postMessage).not.toHaveBeenCalled();
  });

  it("remembers the answer and repeats it next time", async () => {
    const controller = worker("prefix");
    stubServiceWorker(controller, null);

    expect(await announceTunnelReady()).toBe("prefix");
    expect(savedClaim()).toBe("prefix");
    await announceTunnelReady();
    expect(controller.postMessage.mock.calls[1]?.[0]).toMatchObject({ claim: "prefix" });
  });

  // A worker from before sites had addresses serves everything at the root.
  it("takes silence for the root", async () => {
    vi.useFakeTimers();
    stubServiceWorker({ postMessage: vi.fn() }, null);
    const claim = announceTunnelReady();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await claim).toBe("root");
  });
});
