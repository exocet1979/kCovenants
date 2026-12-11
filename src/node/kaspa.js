// Chargement unique du SDK WASM officiel (rusty-kaspa v2.1.0, vendored dans /vendor/kaspa).
import init, * as kaspa from '../../vendor/kaspa/kaspa.js';
import wasmUrl from '../../vendor/kaspa/kaspa_bg.wasm?url';
import { assertWebAssembly } from './wasm-support.js';

let ready = null;

/** Initialise le module WASM une seule fois et renvoie l'espace de noms du SDK. */
export function loadKaspa() {
  if (!ready) {
    // WebAssembly indisponible (Mode Isolement d'Apple, navigateur ancien…) : message explicite au lieu
    // d'une erreur obscure. On ne mémorise pas l'échec, pour réessayer après un changement de réglage.
    try { assertWebAssembly(); } catch (err) { return Promise.reject(err); }
    installCspSafeFunctionShim();
    ready = init({ module_or_path: wasmUrl }).then(() => kaspa);
  }
  return ready;
}

// --- Compatibilité CSP -------------------------------------------------------
//
// Le SDK (workflow-rs, utilisé par le Generator de transactions) évalue ce polyfill avec `new Function(...)` :
//
//     if (!this.requestAnimationFrame){
//         if (this.setImmediate) this.requestAnimationFrame = (callback)=>setImmediate(callback)
//         else this.requestAnimationFrame = (callback)=>setTimeout(callback, 0)
//     }
//
// Notre CSP interdit `unsafe-eval` (et doit continuer à l'interdire : c'est un wallet). Sans ce shim,
// l'appel lève une EvalError et l'estimation/création de transaction ne se termine jamais.
// Le shim remplace UNIQUEMENT ce texte exact par une fonction équivalente écrite en clair ;
// toute autre chaîne est transmise au `Function` d'origine, donc toujours bloquée par la CSP.
const RAF_POLYFILL = `
            if (!this.requestAnimationFrame){
                if (this.setImmediate)
                    this.requestAnimationFrame = (callback)=>setImmediate(callback)
                else
                    this.requestAnimationFrame = (callback)=>setTimeout(callback, 0)
            }
        `.replace(/\s+/g, '');

function rafPolyfill() {
  // `this` = objet global lorsque la fonction est appelée sans receveur (mode non strict de new Function).
  const g = this ?? globalThis;
  if (!g.requestAnimationFrame) {
    if (g.setImmediate) g.requestAnimationFrame = (cb) => g.setImmediate(cb);
    else g.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  }
}

let shimInstalled = false;
function installCspSafeFunctionShim() {
  if (shimInstalled) return;
  shimInstalled = true;
  const NativeFunction = globalThis.Function;
  globalThis.Function = new Proxy(NativeFunction, {
    construct(target, args, newTarget) {
      if (args.length === 1 && typeof args[0] === 'string' && args[0].replace(/\s+/g, '') === RAF_POLYFILL) {
        return function () { return rafPolyfill.call(this === undefined ? globalThis : this); };
      }
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      return Reflect.apply(target, thisArg, args);
    },
  });
}
