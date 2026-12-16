/**
 * True once the address is in public DNS. Asked over HTTPS, because this
 * machine's own resolver would remember a "no" for a while. Now and then
 * Cloudflare hands out an address and never publishes it.
 */
export async function isPublished(
  url: string,
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<boolean> {
  try {
    const { hostname } = new URL(url);
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${hostname}&type=A`, {
      headers: { accept: "application/dns-json" },
    });
    const { Status: status } = (await response.json()) as { Status?: number };
    return status === 0;
  } catch {
    return false;
  }
}

/** The public address in a line of cloudflared's output, if it is there. */
export function tunnelUrl(line: string): string | undefined {
  // api.trycloudflare.com is Cloudflare's own address, named in its errors.
  return /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(line)?.[0];
}
