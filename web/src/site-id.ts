import type { SiteClaim } from "./bridge";
import { validSiteId } from "./sites";

/**
 * Which address this connect tab's site has, across a refresh of the tab and
 * a restart of the Service Worker.
 *
 * The id shows up in the site's URL, so it has nothing to do with the visitor
 * id (visitor-id.ts), which is a credential.
 */

const ID_KEY = "peerpages:site";
const CLAIM_KEY = "peerpages:claim";

/** For a tab whose storage is blocked or full. */
const inMemory = new Map<string, string>();

/** A function, because merely reading `sessionStorage` can throw. */
type GetStorage = () => Storage;

export function siteId(storage: GetStorage = () => sessionStorage): string {
  const stored = read(ID_KEY, storage);
  if (stored !== null && validSiteId(stored)) return stored;
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  write(ID_KEY, id, storage);
  return id;
}

/** What the Service Worker gave this tab, or null if it holds nothing. */
export function savedClaim(storage: GetStorage = () => sessionStorage): SiteClaim | null {
  const claim = read(CLAIM_KEY, storage);
  return claim === "root" || claim === "prefix" ? claim : null;
}

export function saveClaim(
  claim: SiteClaim | null,
  storage: GetStorage = () => sessionStorage,
): void {
  write(CLAIM_KEY, claim, storage);
}

function read(key: string, storage: GetStorage): string | null {
  try {
    return storage().getItem(key) ?? inMemory.get(key) ?? null;
  } catch {
    return inMemory.get(key) ?? null;
  }
}

function write(key: string, value: string | null, storage: GetStorage): void {
  inMemory.delete(key);
  try {
    if (value === null) storage().removeItem(key);
    else storage().setItem(key, value);
  } catch {
    if (value !== null) inMemory.set(key, value);
  }
}
