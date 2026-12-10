// Chargement unique du compilateur Silverscript officiel compilé en WASM (voir tools/silverscript-wasm).
import init, * as silver from '../../vendor/silverscript/silverscript.js';
import wasmUrl from '../../vendor/silverscript/silverscript_bg.wasm?url';

let ready = null;

export function loadSilver() {
  if (!ready) ready = init({ module_or_path: wasmUrl }).then(() => silver);
  return ready;
}
