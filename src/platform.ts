// Plateforme d'exécution : le site web, ou l'app iOS (Capacitor) qui charge le même code dans un WebView.
import { prop } from './util/json.ts';

/** true dans l'app native : le pont de Capacitor y expose `window.Capacitor`. Aucun module Capacitor n'est importé. */
export function isNativeApp(g: unknown = globalThis): boolean {
  const cap = prop(g, 'Capacitor');
  const isNative = prop(cap, 'isNativePlatform');
  return isMethod(isNative) && isNative.call(cap) === true;
}

/** Appelle une méthode d'un plugin natif de l'app par le pont de Capacitor. Le résultat est à vérifier avant usage. */
export async function callNative(plugin: string, method: string, options: Readonly<Record<string, string>> = {}): Promise<unknown> {
  const cap = prop(globalThis, 'Capacitor');
  const call = prop(cap, 'nativePromise');
  if (!isMethod(call)) throw new Error('Pont natif absent.');
  return await call.call(cap, plugin, method, options);
}

const isMethod = (v: unknown): v is (this: unknown, ...args: unknown[]) => unknown => typeof v === 'function';
