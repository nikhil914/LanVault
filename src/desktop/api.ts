export interface DesktopBootstrap {
  apiBase: string;
  desktopToken: string;
}

export async function desktopFetch<T>(
  boot: DesktopBootstrap,
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('x-lanvault-desktop-token', boot.desktopToken);
  if (init.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const response = await fetch(`${boot.apiBase}${path}`, { ...init, headers });
  const text = await response.text();
  const data = text ? (JSON.parse(text) as T & { error?: { message: string } }) : ({} as T);
  if (!response.ok) {
    throw new Error((data as { error?: { message: string } }).error?.message ?? `Request failed (${response.status})`);
  }
  return data;
}

export function desktopWsUrl(boot: DesktopBootstrap): string {
  const url = new URL(boot.apiBase);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws';
  url.searchParams.set('desktopToken', boot.desktopToken);
  return url.toString();
}
