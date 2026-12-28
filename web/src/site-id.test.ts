import { beforeEach, describe, expect, it } from "vitest";

import { saveClaim, savedClaim, selectSite, siteId } from "./site-id";
import { validSiteId } from "./sites";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  } as unknown as Storage;
}

beforeEach(() => {
  selectSite("agent", "default");
});

const blocked = (): Storage => {
  throw new DOMException("blocked", "SecurityError");
};

describe.each([
  ["a working storage", memoryStorage],
  ["a blocked storage", () => null],
])("with %s", (_name, make) => {
  const store = make();
  const storage = store ? () => store : blocked;

  it("keeps one valid id", () => {
    const id = siteId(storage);
    expect(validSiteId(id)).toBe(true);
    expect(siteId(storage)).toBe(id);
  });

  // A tab can be reused for another link, and a duplicated tab copies its
  // storage: the address must not go along to the other site.
  it("keeps the sites of one tab apart", () => {
    const first = siteId(storage);
    saveClaim("root", storage);

    selectSite("agent", "shop");
    expect(siteId(storage)).not.toBe(first);
    expect(savedClaim(storage)).toBeNull();
    selectSite("another-agent", "default");
    expect(siteId(storage)).not.toBe(first);

    selectSite("agent", "default");
    expect(siteId(storage)).toBe(first);
    expect(savedClaim(storage)).toBe("root");
    saveClaim(null, storage);
  });

  it("remembers the claim until it is cleared", () => {
    expect(savedClaim(storage)).toBeNull();
    saveClaim("prefix", storage);
    expect(savedClaim(storage)).toBe("prefix");
    saveClaim("root", storage);
    expect(savedClaim(storage)).toBe("root");
    saveClaim(null, storage);
    expect(savedClaim(storage)).toBeNull();
  });
});

it("replaces an id somebody else wrote", () => {
  const store = memoryStorage();
  store.setItem("peerpages:site:agent:default", "../../x");
  expect(validSiteId(siteId(() => store))).toBe(true);
  expect(siteId(() => store)).not.toBe("../../x");
});
