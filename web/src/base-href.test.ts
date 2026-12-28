import { describe, expect, it } from "vitest";

import { rewriteBaseStream } from "./base-href";
import { INJECT_SCAN_LIMIT } from "./inject";

/** `latin1` in and out: every byte stays visible. */
async function run(chunks: string[]): Promise<string> {
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(c) {
      for (const chunk of chunks) c.enqueue(Uint8Array.from(Buffer.from(chunk, "latin1")));
      c.close();
    },
  });
  const out = await new Response(source.pipeThrough(rewriteBaseStream("/p/"))).arrayBuffer();
  return Buffer.from(out).toString("latin1");
}

const page = (tag: string) => `<!doctype html><html><head>${tag}</head><body>x</body></html>`;

describe("rewriteBaseStream", () => {
  it.each([
    ['<base href="/">', '<base href="/p/">'],
    ["<base href='/'>", "<base href='/p/'>"],
    ["<base href=/>", "<base href=/p/>"],
    ['<BASE target="_self" HREF = "/" />', '<BASE target="_self" HREF = "/p/" />'],
    ['<base target="_top"><base href="/">', '<base target="_top"><base href="/p/">'],
  ])("rewrites %s", async (tag, expected) => {
    expect(await run([page(tag)])).toBe(page(expected));
  });

  it.each([
    '<base href="/app/">',
    '<base href="https://x/">',
    '<base data-href="/">',
    '<base href="/app/"><base href="/">',
    '<basefont href="/">',
    '<a href="/">',
    '</head><base href="/">',
  ])("leaves %s alone", async (tag) => {
    expect(await run([page(tag)])).toBe(page(tag));
  });

  it("finds a tag split anywhere", async () => {
    const html = page('<base href="/">');
    const expected = page('<base href="/p/">');
    for (let i = 0; i <= html.length; i++) {
      expect(await run([html.slice(0, i), html.slice(i)]), `split at ${i}`).toBe(expected);
    }
  });

  it("does not touch bytes outside ASCII", async () => {
    const utf8 = Buffer.from("<title>Şu çığ</title>", "utf8").toString("latin1");
    const windows1254 = "<title>\xdeu \xe7\xfd\xf0</title>";
    for (const title of [utf8, windows1254]) {
      expect(await run([page(`${title}<base href="/">`)])).toBe(page(`${title}<base href="/p/">`));
    }
  });

  it("gives up at the limit", async () => {
    const long = `${"x".repeat(INJECT_SCAN_LIMIT)}<base href="/">`;
    expect(await run([long.slice(0, INJECT_SCAN_LIMIT), long.slice(INJECT_SCAN_LIMIT)])).toBe(long);
    expect(await run([])).toBe("");
  });
});
