import { isTauriAppPlatform } from '@/services/environment';

export const isNimiDesktop = () => process.env['NEXT_PUBLIC_NIMI_CARRIER'] === 'desktop';
export const hasLocalSend = () => isNimiDesktop() || isTauriAppPlatform();
