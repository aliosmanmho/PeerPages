/// <reference lib="webworker" />

/**
 * PeerPages Service Worker — hand-written, built by hand
 * (a BRIEF decision: no vite-plugin-pwa).
 *
 * Its job: catch EVERY `fetch` inside its own scope, hand it to the
 * tunnel page, and stream the response back. That is what makes relative
 * links, CSS, JS, images and fetch/XHR work transparently (BRIEF §2).
 *
 * Limits, on purpose:
 *  - no WebRTC inside a SW, so the page holds the connection and the SW
 *    is only a bridge;
 *  - with the tunnel page closed, navigations are redirected to the
 *    connect screen and subresources get a 503.
 */

import { isAppShellPath, SHELL_DIR } from "./base";
import { rewriteBaseStream } from "./base-href";
import {
  type BridgeProbeReply,
  type BridgeResponse,
  type BridgeResponseHead,
  type BridgeToWorker,
  MAX_BUFFERED_REQUEST_BODY,
  PROBE_TIMEOUT_MS,
  RECONNECT_WAIT_MS,
  RECONNECT_WAIT_NAVIGATE_MS,
  WS_SHIM_FILE,
  WS_SHIM_HEADER,
} from "./bridge";
import { isCrossSiteWrite } from "./cross-site";
import { injectScriptStream } from "./inject";
import { type ProbeResult, type SiteKey, SiteRegistry } from "./site-registry";
import { keepReferrer, prefixLocation, type Route, route, sitePrefix } from "./sites";

declare const self: ServiceWorkerGlobalScope;

/**
 * The SW scope — decided at RUNTIME, not at build time.
 *
 * We do not use `import.meta.env.BASE_URL` because the SW goes through a
 * separate vite build and the two builds' `base` values can drift apart
 * (they did once: the SW trimmed the path prefix wrongly and asked the
 * local server for /PeerPages/index.html, a 404). `registration.scope` is
 * always right: it is the scope the page registered the SW with.
 */
const SCOPE_PATH = new URL(self.registration.scope).pathname;

/** Which tab holds the tunnel of which site. */
const sites = new SiteRegistry({
  alive: async (clientId) => (await self.clients.get(clientId)) !== undefined,
  probe: async (clientId) => {
    const client = await self.clients.get(clientId);
    return client ? probe(client) : null;
  },
  probeAll: probeConnectTabs,
  now: Date.now,
});

self.addEventListener("install", () => {
  // Take over immediately so the user does not have to close and reopen
  self.skipWaiting();
});

self.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event: ExtendableMessageEvent) => {
  const msg = event.data as BridgeToWorker | undefined;
  if (!msg || typeof msg !== "object") return;

  switch (msg.type) {
    case "bridge-tunnel-ready": {
      const clientId = clientIdOf(event);
      if (!clientId) break;
      const port = event.ports[0];
      event.waitUntil(
        sites.ready(clientId, msg.siteId ?? "", msg.claim ?? null).then((claim) => {
          port?.postMessage({ type: "bridge-site-assigned", claim });
        }),
      );
      break;
    }
    case "bridge-tunnel-gone":
      sites.gone(clientIdOf(event), msg.siteId ?? "");
      break;
    case "bridge-tunnel-reconnecting":
      sites.reconnecting(clientIdOf(event), msg.siteId ?? "", msg.claim ?? null);
      break;
    case "bridge-ws-open": {
      // The shim's WebSocket request (phase 6): find the tunnel owner and
      // PASS the port along. After that it is page to page; the SW can
      // be killed while idle and a long-lived socket cannot rely on it.
      const port = event.ports[0];
      if (!port) break;
      event.waitUntil(forwardWsOpen(event.source, msg.path, msg.protos, port));
      break;
    }
    default:
      break;
  }
});

function clientIdOf(event: ExtendableMessageEvent): string {
  return event.source && "id" in event.source ? event.source.id : "";
}

/** The site a routed request belongs to, or null when there is none. */
function siteKey(to: Route): SiteKey | null {
  if (to.kind === "site") return to.id;
  return to.kind === "root" ? "root" : null;
}

/**
 * Forwards the shim's ws request to the tunnel-owner page.
 *
 * The shim only strips the scope; which site the socket is for depends on
 * the page that opened it, as with a fetch.
 *
 * With no tunnel it closes the port with 1013: the shim sees that as
 * `onclose` and the page runs its own retry logic (both Vite and
 * Socket.IO do).
 */
async function forwardWsOpen(
  source: ExtendableMessageEvent["source"],
  localPath: string,
  protos: readonly string[],
  port: MessagePort,
): Promise<void> {
  const to = route(
    {
      url: new URL(SCOPE_PATH + localPath.slice(1), self.location.origin).toString(),
      mode: "websocket",
      referrer: "",
      clientUrl: source && "url" in source ? source.url : null,
    },
    SCOPE_PATH,
  );
  const site = siteKey(to);
  const client = site && (await findTunnelClient(site));
  if (!client || !("path" in to)) {
    port.postMessage({ type: "ws-close", code: 1013, reason: "no tunnel" });
    port.close();
    return;
  }
  try {
    client.postMessage({ type: "bridge-ws-open-forward", path: to.path, protos }, [port]);
  } catch {
    port.postMessage({ type: "ws-close", code: 1011, reason: "bridge failed" });
    port.close();
  }
}

self.addEventListener("fetch", (event: FetchEvent) => {
  const request = event.request;

  // Only requests inside our own scope (BRIEF security principle 5).
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(SCOPE_PATH)) return;

  // The app shell never sends its own files through the tunnel: we would
  // need a tunnel to open the connect screen (chicken and egg).
  if (isAppShellPath(url.pathname, SCOPE_PATH)) return;

  event.respondWith(handle(request, event.clientId));
});

/** There is nobody to ask: the connect screen, or a 503. */
function noTunnel(request: Request): Response {
  if (request.mode === "navigate") {
    // Back to the connect screen, which opens without the tunnel.
    return Response.redirect(
      new URL(`${SCOPE_PATH}${SHELL_DIR}connect/`, self.location.origin).toString(),
      302,
    );
  }
  return new Response("peerpages: tunnel is not open\n", {
    status: 503,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function handle(request: Request, clientId: string): Promise<Response> {
  if (isCrossSiteWrite(request, self.location.origin)) {
    return new Response("peerpages: refused a form sent from another site\n", {
      status: 403,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  const page = clientId ? await self.clients.get(clientId) : undefined;
  const to = route(
    {
      url: request.url,
      mode: request.mode,
      referrer: request.referrer,
      clientUrl: page?.url ?? null,
    },
    SCOPE_PATH,
  );
  // 307 and not 302: a form keeps its method and its body.
  if (to.kind === "redirect") {
    return Response.redirect(new URL(to.to, self.location.origin).toString(), 307);
  }
  if (to.kind === "unknown") return noTunnel(request);

  const site = to.kind === "site" ? to.id : "root";
  const prefix = to.kind === "site" ? sitePrefix(SCOPE_PATH, to.id) : null;
  let client = await findTunnelClient(site);

  // If the page is reconnecting we do not reject the request outright:
  // after sleep/wake the site looks slow rather than broken.
  if (!client && sites.isReconnecting(site)) {
    const waitMs = request.mode === "navigate" ? RECONNECT_WAIT_NAVIGATE_MS : RECONNECT_WAIT_MS;
    await sites.waitFor(site, waitMs);
    client = await findTunnelClient(site);
  }

  if (!client) return noTunnel(request);

  let body: ArrayBuffer | null = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    try {
      body = await readLimitedBody(request);
    } catch (err) {
      return new Response(`peerpages: request body unreadable (${String(err)})\n`, {
        status: 413,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
  }

  let response = await forward(client, request, to.path, prefix, body);

  // If the tunnel dropped during this very request the page returns a
  // "retryable" error, meaning the request never reached the target. We
  // wait briefly for the reconnect and try ONCE more — only for
  // idempotent requests, since we cannot know whether a POST arrived.
  if (response === RETRY_TUNNEL) {
    const idempotent = request.method === "GET" || request.method === "HEAD";
    if (idempotent) {
      await sites.waitFor(
        site,
        request.mode === "navigate" ? RECONNECT_WAIT_NAVIGATE_MS : RECONNECT_WAIT_MS,
      );
      const retryClient = await findTunnelClient(site);
      if (retryClient) {
        response = await forward(retryClient, request, to.path, prefix, body);
      }
    }
  }

  if (response === RETRY_TUNNEL) {
    return new Response("peerpages: tunnel is not open\n", {
      status: 502,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }
  return response;
}

/**
 * The answer from forward() meaning "there was no tunnel, nothing sent".
 *
 * A separate value rather than a Response: the caller decides whether it
 * may retry.
 */
const RETRY_TUNNEL = Symbol("retry-tunnel");

/** Buffers the request body up to a bounded size. */
async function readLimitedBody(request: Request): Promise<ArrayBuffer | null> {
  const buf = await request.clone().arrayBuffer();
  if (buf.byteLength === 0) return null;
  if (buf.byteLength > MAX_BUFFERED_REQUEST_BODY) {
    throw new Error(`body too large: ${buf.byteLength} bytes`);
  }
  return buf;
}

/**
 * Forwards the request to the tunnel page and streams the response back.
 *
 * `path` is what the local server expects ("/index.html" for
 * "/PeerPages/index.html"); `prefix` is set when the site is not at the
 * scope root.
 *
 * The full body is never awaited: a Response is built as soon as `res`
 * arrives and chunks are written to the stream as they come (BRIEF phase 1).
 */
function forward(
  client: Client,
  request: Request,
  path: string,
  prefix: string | null,
  body: ArrayBuffer | null,
): Promise<Response | typeof RETRY_TUNNEL> {
  return new Promise<Response | typeof RETRY_TUNNEL>((resolve, reject) => {
    const channel = new MessageChannel();
    let settled = false;
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closed = false;
    const queued: Uint8Array[] = [];

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        for (const chunk of queued) c.enqueue(chunk);
        queued.length = 0;
        if (closed) c.close();
      },
      cancel() {
        channel.port1.close();
      },
    });

    const enqueue = (chunk: Uint8Array) => {
      if (controller) {
        controller.enqueue(chunk);
        return;
      }
      queued.push(chunk);
    };

    const finish = () => {
      closed = true;
      if (controller) {
        try {
          controller.close();
        } catch {
          // It may already be closed.
        }
      }
      channel.port1.close();
    };

    const fail = (message: string, retryable = false) => {
      if (!settled) {
        settled = true;
        channel.port1.close();
        if (retryable) {
          resolve(RETRY_TUNNEL);
          return;
        }
        resolve(
          new Response(`peerpages: ${message}\n`, {
            status: 502,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "no-store",
            },
          }),
        );
        return;
      }
      closed = true;
      if (controller) {
        controller.error(new Error(message));
      }
      channel.port1.close();
    };

    channel.port1.onmessage = (ev: MessageEvent<BridgeResponse>) => {
      const msg = ev.data;
      switch (msg.type) {
        case "res": {
          if (settled) return;
          settled = true;
          resolve(buildResponse(msg, stream, prefix));
          break;
        }
        case "chunk":
          enqueue(new Uint8Array(msg.data));
          break;
        case "end":
          finish();
          break;
        case "error":
          fail(msg.message, msg.retryable === true);
          break;
      }
    };

    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });

    try {
      client.postMessage(
        {
          type: "bridge-req",
          method: request.method,
          path,
          headers,
          body,
        },
        body ? [channel.port2, body] : [channel.port2],
      );
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * Builds the response and injects the WebSocket shim when needed (phase 6).
 *
 * Injection happens ONLY when both hold: the agent set the
 * `x-peerpages-ws-shim` marker (i.e. `--inject-ws-shim` was passed) AND
 * the response is HTML.
 *
 * A site under a prefix also needs its redirects, its referrer policy and
 * its `<base href="/">` to follow it there. Nothing else is ever touched.
 *
 * The marker does NOT reach the visitor: it is a detail between us and
 * the agent, not something the page should see.
 */
function buildResponse(
  msg: BridgeResponseHead,
  stream: ReadableStream<Uint8Array>,
  prefix: string | null,
): Response {
  const headers = new Headers(msg.headers);
  const wantsShim = headers.get(WS_SHIM_HEADER) === "1";
  headers.delete(WS_SHIM_HEADER);

  if (prefix) {
    const location = headers.get("location");
    if (location) headers.set("location", prefixLocation(location, prefix));
    const policy = keepReferrer(headers.get("referrer-policy"));
    if (policy) headers.set("referrer-policy", policy);
  }

  if (!statusAllowsBody(msg.status)) {
    return new Response(null, { status: msg.status, headers });
  }

  let body = stream;
  if (isHTMLResponse(headers.get("content-type"))) {
    if (prefix) body = body.pipeThrough(rewriteBaseStream(prefix));
    if (wantsShim) body = body.pipeThrough(injectScriptStream(SCOPE_PATH + WS_SHIM_FILE));
  }

  return new Response(body, { status: msg.status, headers });
}

/** Is this content-type HTML (parameters ignored)? */
function isHTMLResponse(contentType: string | null): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "text/html" || mime === "application/xhtml+xml";
}

/** 204/205/304 carry no body; the Response constructor would throw. */
function statusAllowsBody(status: number): boolean {
  return status !== 204 && status !== 205 && status !== 304;
}

async function findTunnelClient(site: SiteKey): Promise<Client | null> {
  const clientId = await sites.find(site);
  return clientId ? ((await self.clients.get(clientId)) ?? null) : null;
}

/**
 * Asks every connect tab what it holds.
 *
 * Only those: a tab showing a shared site never answers, and each one would
 * cost the whole time limit.
 */
async function probeConnectTabs(): Promise<ProbeResult[]> {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const replies = await Promise.all(
    windows.filter((w) => isConnectTab(new URL(w.url).pathname)).map(probe),
  );
  return replies.filter((r) => r !== null);
}

function isConnectTab(pathname: string): boolean {
  // The second is where the connect screen was before it moved.
  return isAppShellPath(pathname, SCOPE_PATH) || pathname.startsWith(`${SCOPE_PATH}connect/`);
}

function probe(client: Client): Promise<ProbeResult | null> {
  return new Promise<ProbeResult | null>((resolve) => {
    const channel = new MessageChannel();
    const settle = (result: ProbeResult | null) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(result);
    };
    const timer = setTimeout(() => settle(null), PROBE_TIMEOUT_MS);

    channel.port1.onmessage = (ev: MessageEvent<BridgeProbeReply>) => {
      const { hasTunnel, siteId, claim } = ev.data;
      settle({
        clientId: client.id,
        hasTunnel,
        siteId: siteId ?? "",
        // A page from before sites had addresses can only be at the root.
        claim: siteId === undefined ? (hasTunnel ? "root" : null) : (claim ?? null),
      });
    };

    try {
      client.postMessage({ type: "bridge-probe" }, [channel.port2]);
    } catch {
      settle(null);
    }
  });
}
