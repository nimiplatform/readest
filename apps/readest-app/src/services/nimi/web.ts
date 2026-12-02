import { createWebNimiAppSession, type NimiRemoteAppConfig } from '@nimiplatform/kit/auth/app/web';
import { supabase } from '@/utils/supabase';

declare const __NIMI_APP_WEB_CONFIG__: NimiRemoteAppConfig;

// Readest Cloud is optional. Scope a signed-in reader to their verified Cloud
// session, and rotate the binding when that user signs out or changes accounts.
export async function createReadestSession() {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const guest = 'readest-guest';
  const identify = async (token?: string) => {
    if (!token) return guest;
    const { data, error } = await supabase.auth.getClaims(token);
    if (error || !data) throw error ?? new Error('Unable to verify the Readest Cloud session.');
    const context = data.claims.session_id;
    if (typeof context !== 'string' || !context)
      throw new Error('Readest Cloud returned an incomplete session.');
    return context;
  };
  let key: string | null = await identify(data.session?.access_token);
  return createWebNimiAppSession({
    ...__NIMI_APP_WEB_CONFIG__,
    language: navigator.language.startsWith('zh') ? 'zh' : 'en',
    accountBinding: {
      current: () => (key ? { contextKey: key } : null),
      subscribe(listener) {
        let pending = 0;
        const { data } = supabase.auth.onAuthStateChange((_event, session) => {
          const ticket = ++pending;
          // Supabase holds its auth lock inside this callback.
          setTimeout(() => {
            void identify(session?.access_token).then(update, () => update(null));
            function update(next: string | null) {
              if (ticket !== pending || next === key) return;
              key = next;
              listener();
            }
          }, 0);
        });
        return () => {
          pending++;
          data.subscription.unsubscribe();
        };
      },
    },
  });
}
