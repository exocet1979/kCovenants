// Chargement unique du compilateur Silverscript officiel compilé en WASM (voir tools/silverscript-wasm).
import init, * as silver from '../../vendor/silverscript/silverscript.js';
import wasmUrl from '../../vendor/silverscript/silverscript_bg.wasm?url';
import { assertWebAssembly } from '../node/wasm-support.ts';

/** Espace de noms du compilateur (types de vendor/silverscript/silverscript.d.ts). */
export type Silver = typeof silver;

let ready: Promise<Silver> | null = null;

export function loadSilver(): Promise<Silver> {
  if (!ready) {
    try { assertWebAssembly(); } catch (err) { return Promise.reject(err); }
    ready = init({ module_or_path: wasmUrl }).then(() => silver);
  }
  return ready;
}
