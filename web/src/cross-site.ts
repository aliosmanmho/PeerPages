/**
 * Is this a form that another website sent to the shared site?
 *
 * The agent keeps the visitor's cookies and adds them to every request
 * that comes through the tunnel, so the browser no longer applies
 * `SameSite`. Without this check any page could post a form as the visitor.
 *
 * Only navigations can come from another site: a worker sees the fetches of
 * its own pages alone. A form that hides where it came from is refused too,
 * which also refuses the forms of a site that sends
 * `Referrer-Policy: no-referrer`.
 */
export function isCrossSiteWrite(
  req: { readonly mode: string; readonly method: string; readonly referrer: string },
  origin: string,
): boolean {
  if (req.mode !== "navigate") return false;
  if (req.method === "GET" || req.method === "HEAD") return false;
  try {
    return new URL(req.referrer).origin !== origin;
  } catch {
    return true;
  }
}
