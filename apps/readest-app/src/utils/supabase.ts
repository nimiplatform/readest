import { createClient } from '@supabase/supabase-js';
import { getRuntimeConfig } from '@/services/runtimeConfig';
import { withAuthRequestTimeout } from './authRequestTimeout';

const supabaseUrl =
  getRuntimeConfig()?.supabaseUrl ||
  process.env['SUPABASE_URL'] ||
  process.env['NEXT_PUBLIC_SUPABASE_URL'] ||
  atob(process.env['NEXT_PUBLIC_DEFAULT_SUPABASE_URL_BASE64'] ?? '');
const supabaseAnonKey =
  getRuntimeConfig()?.supabaseAnonKey ||
  process.env['SUPABASE_ANON_KEY'] ||
  process.env['NEXT_PUBLIC_SUPABASE_ANON_KEY'] ||
  atob(process.env['NEXT_PUBLIC_DEFAULT_SUPABASE_KEY_BASE64'] ?? '');

// supabase-js persists the session under a key derived from the URL's first
// host label. Readest Cloud keeps the key from its original host so moving the
// client to another of its hosts doesn't sign everyone out.
const READEST_CLOUD_HOSTS = [
  'readest.supabase.co',
  'vbsyxfusjjqdxkjqlysc.supabase.co',
  'auth.readest.com',
];

// Some ISPs block *.supabase.co (#6416), so Readest Cloud sends password sign-in
// and the calls that keep such a session alive through a Worker on readest.com
// (workers/auth-proxy). OAuth and email links stay on the Supabase host: their
// callbacks land there, and a proxy can't change that.
const AUTH_PROXY_URL = 'https://auth-cf.readest.com';

const isProxiedAuthRequest = ({ pathname, searchParams }: URL) =>
  pathname === '/auth/v1/logout' ||
  (pathname === '/auth/v1/token' &&
    ['password', 'refresh_token'].includes(searchParams.get('grant_type') ?? ''));

const authFetch = withAuthRequestTimeout((input, init) => fetch(input, init));

// A network that can't reach the proxy host (a filter that blocks the new
// domain) goes to the Supabase host instead, as before the proxy existed;
// otherwise every refresh fails and the reader is signed out (#7538). Only a
// failed or timed-out connection falls back: an answer from the proxy is final.
// Each attempt gets its own time limit, so a proxy that never answers still
// leaves time for the Supabase host.
const proxyAuthFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!isProxiedAuthRequest(url)) return authFetch(input, init);
  try {
    return await authFetch(`${AUTH_PROXY_URL}${url.pathname}${url.search}`, init);
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    return authFetch(input, init);
  }
};

const hostname = supabaseUrl ? new URL(supabaseUrl).hostname : '';
const readestCloud = READEST_CLOUD_HOSTS.includes(hostname);
const storageKey = readestCloud
  ? 'sb-readest-auth-token'
  : `sb-${hostname.split('.')[0]}-auth-token`;

// A local library can be opened in a build without a Readest Cloud endpoint.
export const supabase =
  supabaseUrl && supabaseAnonKey
    ? createClient(supabaseUrl, supabaseAnonKey, {
        auth: { storageKey },
        global: { fetch: readestCloud ? proxyAuthFetch : authFetch },
      })
    : null;

// The SDK may be offline while refreshing at startup. Its persisted session
// supplies the same account's offline plan and one startup recovery attempt.
export function readCachedReadestSession() {
  if (!supabase) return null;
  const stored = localStorage.getItem(storageKey);
  if (!stored) return null;
  try {
    const session = JSON.parse(stored);
    if (
      typeof session?.user?.id !== 'string' ||
      typeof session.access_token !== 'string' ||
      typeof session.refresh_token !== 'string'
    )
      return null;
    return {
      userId: session.user.id as string,
      accessToken: session.access_token as string,
      refreshToken: session.refresh_token as string,
    };
  } catch {
    return null;
  }
}

export const createSupabaseClient = (accessToken?: string) => {
  return createClient(supabaseUrl, supabaseAnonKey, {
    global: {
      headers: accessToken
        ? {
            Authorization: `Bearer ${accessToken}`,
          }
        : {},
    },
  });
};

export const createSupabaseAdminClient = () => {
  const supabaseAdminKey = process.env['SUPABASE_ADMIN_KEY'] || '';
  return createClient(supabaseUrl, supabaseAdminKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
};
