/**
 * The transform that turns `<base href="/">` into the site's own prefix.
 *
 * Client-side routers such as Blazor's take their root from this tag, and
 * under a prefix that root is no longer "/". It is the only markup we
 * rewrite: links and scripts are left to the Service Worker's routing.
 */

import { INJECT_SCAN_LIMIT } from "./inject";

/** `<basefont` is another tag. */
const BASE_TAG = /<base(?=[\s/>])[^>]*(>?)/gi;
const HREF = /\shref\s*=\s*("[^"]*"|'[^']*'|[^\s>"']+)/i;
const HEAD_ENDS = /<\/head|<body/i;

type Plan =
  /** More bytes are needed. */
  | "wait"
  /** Nothing to rewrite. */
  | "pass"
  /** The index right after the "/" of the href. */
  | number;

function planRewrite(text: string, atEnd: boolean): Plan {
  const headEnd = text.search(HEAD_ENDS);
  const head = headEnd >= 0 ? text.slice(0, headEnd) : text;

  for (const tag of head.matchAll(BASE_TAG)) {
    if (tag[1] === "") break; // The tag is not complete yet.
    const href = HREF.exec(tag[0]);
    if (!href) continue;
    // Only the first href counts, in a browser too.
    const value = href[1] ?? "";
    if (value.replace(/["']/g, "") !== "/") return "pass";
    const end = tag.index + href.index + href[0].length;
    return value === "/" ? end : end - 1;
  }

  return headEnd >= 0 || atEnd || text.length >= INJECT_SCAN_LIMIT ? "pass" : "wait";
}

/** `prefix` starts and ends with "/". */
export function rewriteBaseStream(
  prefix: string,
): TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>> {
  const extra = new TextEncoder().encode(prefix.slice(1));
  // Not UTF-8: with one character per byte, a text index is a byte index.
  const decoder = new TextDecoder("latin1");
  let buffer = new Uint8Array(0) as Uint8Array<ArrayBuffer>;
  let done = false;

  const flush = (
    controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>,
    atEnd: boolean,
  ): void => {
    const plan = planRewrite(decoder.decode(buffer), atEnd);
    if (plan === "wait") return;
    done = true;
    if (plan === "pass") {
      if (buffer.byteLength > 0) controller.enqueue(buffer);
      return;
    }
    controller.enqueue(buffer.slice(0, plan));
    controller.enqueue(extra);
    controller.enqueue(buffer.slice(plan));
  };

  return new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      if (done) {
        controller.enqueue(chunk);
        return;
      }
      const joined = new Uint8Array(buffer.byteLength + chunk.byteLength);
      joined.set(buffer, 0);
      joined.set(chunk, buffer.byteLength);
      buffer = joined;
      flush(controller, false);
    },
    flush(controller) {
      if (!done) flush(controller, true);
    },
  });
}
