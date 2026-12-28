import { describe, expect, it } from "vitest";
import { isCrossSiteWrite } from "./cross-site";

const ORIGIN = "https://x.github.io";
const post = (referrer: string) => ({ mode: "navigate", method: "POST", referrer });

describe("isCrossSiteWrite", () => {
  it("refuses a form sent from another origin", () => {
    expect(isCrossSiteWrite(post("https://evil.example/page"), ORIGIN)).toBe(true);
    // A prefix is not an origin.
    expect(isCrossSiteWrite(post("https://x.github.io.evil.example/"), ORIGIN)).toBe(true);
    expect(isCrossSiteWrite(post("https://x.github.io:8443/"), ORIGIN)).toBe(true);
  });

  // The sender can hide where the form came from, so not knowing is a no.
  it("refuses a form that does not say where it came from", () => {
    expect(isCrossSiteWrite(post(""), ORIGIN)).toBe(true);
    expect(isCrossSiteWrite(post("about:client"), ORIGIN)).toBe(true);
  });

  it("lets the site's own forms through", () => {
    expect(isCrossSiteWrite(post("https://x.github.io/PeerPages/login?a=1"), ORIGIN)).toBe(false);
  });

  it("lets a link from anywhere through", () => {
    for (const method of ["GET", "HEAD"]) {
      const req = { mode: "navigate", method, referrer: "https://evil.example/" };
      expect(isCrossSiteWrite(req, ORIGIN)).toBe(false);
    }
  });

  // Only a page this worker controls can send one of these through it.
  it("lets fetch and XHR through", () => {
    const req = { mode: "cors", method: "POST", referrer: "" };
    expect(isCrossSiteWrite(req, ORIGIN)).toBe(false);
  });
});
