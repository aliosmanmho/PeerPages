import { describe, expect, it } from "vitest";
import { validVisitorID } from "./nostr/signaling";
import { visitorId } from "./visitor-id";

/** An in-memory Storage; the tests run in Node, which has none. */
function memoryStorage(overrides: Partial<Storage> = {}): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (k) => items.get(k) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (k) => void items.delete(k),
    setItem: (k, v) => void items.set(k, v),
    ...overrides,
  };
}

const AGENT = "a".repeat(64);
const OTHER = "b".repeat(64);

describe("visitorId", () => {
  it("creates an id the protocol accepts", () => {
    const s = memoryStorage();
    expect(validVisitorID(visitorId(AGENT, "", () => s))).toBe(true);
  });

  it("returns the same id after a refresh", () => {
    const s = memoryStorage();
    const first = visitorId(AGENT, "", () => s);
    expect(visitorId(AGENT, "", () => s)).toBe(first);
    expect(s.getItem(`peerpages:vid:${AGENT}:`)).toBe(first);
  });

  // An id shared between agents would let one agent's owner act as the
  // visitor on another.
  it("is different for every agent and target", () => {
    const s = memoryStorage();
    const ids = [
      visitorId(AGENT, "", () => s),
      visitorId(AGENT, "admin", () => s),
      visitorId(OTHER, "", () => s),
    ];
    expect(new Set(ids).size).toBe(3);
  });

  it("replaces a stored value that is not an id", () => {
    const s = memoryStorage();
    s.setItem(`peerpages:vid:${AGENT}:`, "tampered");
    const id = visitorId(AGENT, "", () => s);
    expect(validVisitorID(id)).toBe(true);
    expect(visitorId(AGENT, "", () => s)).toBe(id);
  });

  // With storage blocked the tunnel still has to open, and a reconnect in
  // the same tab still has to be the same visitor.
  it("keeps the id in memory when storage is blocked", () => {
    const blocked = () => {
      throw new Error("SecurityError");
    };
    const id = visitorId(AGENT, "blocked", blocked);
    expect(validVisitorID(id)).toBe(true);
    expect(visitorId(AGENT, "blocked", blocked)).toBe(id);
  });

  it("keeps the id in memory when storage is full", () => {
    const full = memoryStorage({
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    });
    const id = visitorId(AGENT, "full", () => full);
    expect(validVisitorID(id)).toBe(true);
    expect(visitorId(AGENT, "full", () => full)).toBe(id);
  });
});
