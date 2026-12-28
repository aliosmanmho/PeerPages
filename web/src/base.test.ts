import { describe, expect, it } from "vitest";
import { CONNECT_PATH, isAppShellPath, SHELL_DIR } from "./base";
import { WS_SHIM_FILE } from "./bridge";

describe("isAppShellPath", () => {
  // Both ways of publishing: a project page and a root page.
  describe.each(["/PeerPages/", "/"])("with the base %s", (base) => {
    it("it recognises the app shell files", () => {
      for (const path of [
        "sw.js",
        "_peerpages",
        "_peerpages/",
        "_peerpages/connect/",
        "_peerpages/connect/index.html",
        "_peerpages/assets/connect-abc123.js",
        // Phase 6: the shim must NOT go through the tunnel.
        WS_SHIM_FILE,
        "_peerpages/s",
        "_peerpages/style.css",
      ]) {
        expect(isAppShellPath(base + path, base), path).toBe(true);
      }
    });

    /**
     * The scope root ITSELF is not app shell: that is the local site's root
     * and with the tunnel open it goes through the tunnel (the decision in
     * BRIEF section 8).
     */
    it("it leaves the scope root and the site paths to the tunnel", () => {
      for (const path of ["", "index.html", "api/items", "style.css", "logo.png"]) {
        expect(isAppShellPath(base + path, base), path).toBe(false);
      }
    });

    // Sites that share the origin with another one live here.
    it("it leaves the sites' own addresses to the tunnel", () => {
      for (const path of ["_peerpages/s/", "_peerpages/s/0123456789abcdef/index.html"]) {
        expect(isAppShellPath(base + path, base), path).toBe(false);
      }
    });

    // These used to be the app shell's, so a site that has them was
    // answered with the wrong file.
    it("it leaves common names to the site", () => {
      for (const path of [
        "connect",
        "connect/",
        "connect/index.html",
        "assets/x.js",
        "ws-shim.js",
        "favicon.ico",
        "_peerpages-other/",
      ]) {
        expect(isAppShellPath(base + path, base), path).toBe(false);
      }
    });
  });

  it("it refuses paths outside the scope", () => {
    expect(isAppShellPath("/baska/", "/PeerPages/")).toBe(false);
    expect(isAppShellPath("/", "/PeerPages/")).toBe(false);
    expect(isAppShellPath("/_peerpages/connect/", "/PeerPages/")).toBe(false);
  });

  it("the connect screen is app shell", () => {
    expect(CONNECT_PATH).toBe(`/${SHELL_DIR}connect/`);
    expect(isAppShellPath(CONNECT_PATH)).toBe(true);
  });
});
