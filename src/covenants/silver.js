// Chargement unique du compilateur Silverscript officiel compilé en WASM (voir tools/silverscript-wasm).
import init, * as silver from '../../vendor/silverscript/silverscript.js';
import wasmUrl from '../../vendor/silverscript/silverscript_bg.wasm?url';
import { assertWebAssembly } from '../node/wasm-support.ts';

let ready = null;

export function loadSilver() {
  if (!ready) {
    try { assertWebAssembly(); } catch (err) { return Promise.reject(err); }
    ready = init({ module_or_path: wasmUrl }).then(() => silver);
  }
  return ready;
}
