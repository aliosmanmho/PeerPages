import { afterEach, describe, expect, it, vi } from "vitest";

import { announceTunnelReady, installBridge } from "./page-bridge";

afterEach(() => {
  vi.unstubAllGlobals();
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

describe("announcing to the Service Worker", () => {
  it("reaches the active worker when the page has no controller", async () => {
    const active = { postMessage: vi.fn() };
    stubServiceWorker(null, active);
    installBridge(() => null);
    await Promise.resolve();

    announceTunnelReady();
    expect(active.postMessage).toHaveBeenCalledWith({ type: "bridge-tunnel-ready" });
  });

  it("prefers the controller when there is one", async () => {
    const controller = { postMessage: vi.fn() };
    const active = { postMessage: vi.fn() };
    stubServiceWorker(controller, active);
    installBridge(() => null);
    await Promise.resolve();

    announceTunnelReady();
    expect(controller.postMessage).toHaveBeenCalledOnce();
    expect(active.postMessage).not.toHaveBeenCalled();
  });
});
