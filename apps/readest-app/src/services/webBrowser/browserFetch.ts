import { invoke } from '@tauri-apps/api/core';

interface BrowserResource {
  url: string;
  status: number;
  contentType: string;
  body: string;
}

/** Native GET using the browser's persistent cookie store. Cookies never cross IPC. */
export async function browserFetch(url: string, init?: RequestInit): Promise<Response> {
  const signal = init?.signal;
  signal?.throwIfAborted();
  if (process.env['NEXT_PUBLIC_NIMI_CARRIER'] === 'desktop') {
    const { invokeShell } = await import('@nimiplatform/kit/shell/renderer/bridge');
    const resource = await invokeShell<
      ({ authorized: true } & BrowserResource) | { authorized: false }
    >('readest.browser.fetch', { url });
    signal?.throwIfAborted();
    // A previously selected site's protected cookie jar stays in its Host.
    // Ordinary pages and cross-site images still use the browser's CORS policy.
    if (!resource.authorized) return fetch(url, { ...init, credentials: 'omit' });
    return resourceResponse(resource);
  }
  const resource = await new Promise<BrowserResource>((resolve, reject) => {
    const abort = () => reject(new DOMException('Request cancelled', 'AbortError'));
    signal?.addEventListener('abort', abort, { once: true });
    invoke<BrowserResource>('fetch_web_browser_resource', {
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    })
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener('abort', abort));
  });
  signal?.throwIfAborted();
  return resourceResponse(resource);
}

function resourceResponse(resource: BrowserResource): Response {
  const bytes = Uint8Array.from(atob(resource.body), (c) => c.charCodeAt(0));
  const response = new Response([204, 205, 304].includes(resource.status) ? null : bytes, {
    status: resource.status,
    headers: { 'content-type': resource.contentType },
  });
  Object.defineProperty(response, 'url', { value: resource.url });
  return response;
}
