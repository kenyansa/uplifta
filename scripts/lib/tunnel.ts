/** The public address in a line of cloudflared's output, if it is there. */
export function tunnelUrl(line: string): string | undefined {
  // api.trycloudflare.com is Cloudflare's own address, named in its errors.
  return /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(line)?.[0];
}
