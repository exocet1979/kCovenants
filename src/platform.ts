// Plateforme d'exécution : le site web, ou l'app iOS (Capacitor) qui charge le même code dans un WebView.
import { prop } from './util/json.ts';

/** true dans l'app native : le pont de Capacitor y expose `window.Capacitor`. Aucun module Capacitor n'est importé. */
export function isNativeApp(g: unknown = globalThis): boolean {
  const cap = prop(g, 'Capacitor');
  const isNative = prop(cap, 'isNativePlatform');
  return isMethod(isNative) && isNative.call(cap) === true;
}

const isMethod = (v: unknown): v is (this: unknown) => unknown => typeof v === 'function';
