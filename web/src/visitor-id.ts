import { VISITOR_ID_LENGTH, validVisitorID } from "./nostr/signaling";

/**
 * Who this visitor is, across reconnects and refreshes of the connect tab.
 *
 * The agent keeps the visitor's cookies under this id, so it is a
 * CREDENTIAL (protocol/signaling.md). That is why it lives in
 * `sessionStorage` and not `localStorage`: the shared site runs on the same
 * origin in another tab, and `sessionStorage` is per tab. It would only be
 * copied into a tab opened WITH an opener, so the link to the shared site
 * has to keep its `rel="noopener"`.
 */

/** For a tab whose storage is blocked or full. */
const inMemory = new Map<string, string>();

/**
 * Returns this tab's id for the given agent and target, creating it on the
 * first call.
 *
 * `storage` is a function because merely reading `sessionStorage` throws
 * when the browser blocks it.
 */
export function visitorId(
  pubkey: string,
  target: string,
  storage: () => Storage = () => sessionStorage,
): string {
  const key = `peerpages:vid:${pubkey}:${target}`;

  try {
    const stored = storage().getItem(key);
    if (stored !== null && validVisitorID(stored)) return stored;
  } catch {
    // Blocked: the in-memory copy below takes over.
  }

  const id = inMemory.get(key) ?? newVisitorId();
  try {
    storage().setItem(key, id);
  } catch {
    inMemory.set(key, id);
  }
  return id;
}

function newVisitorId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(VISITOR_ID_LENGTH / 2));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
