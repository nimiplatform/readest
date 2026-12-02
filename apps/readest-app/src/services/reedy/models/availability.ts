import { isTauriAppPlatform } from '@/services/environment';

export const supportsReedy = () =>
  process.env['NEXT_PUBLIC_NIMI_CARRIER'] === 'desktop' || isTauriAppPlatform();
