// Chargement unique du SDK WASM officiel (rusty-kaspa v2.1.0, vendored dans /vendor/kaspa).
import init, * as kaspa from '../../vendor/kaspa/kaspa.js';
import wasmUrl from '../../vendor/kaspa/kaspa_bg.wasm?url';
import { assertWebAssembly } from './wasm-support.ts';

/** Espace de noms du SDK Kaspa (types de vendor/kaspa/kaspa.d.ts). */
export type Kaspa = typeof kaspa;

let ready: Promise<Kaspa> | null = null;

/** Initialise le module WASM une seule fois et renvoie l'espace de noms du SDK. */
export function loadKaspa(): Promise<Kaspa> {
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

/** Objet global vu par le polyfill (fenêtre, worker ou Node). */
interface RafHost {
  requestAnimationFrame?: unknown;
  setImmediate?: unknown;
}

/** Fonction appelable avec un receveur et des arguments quelconques. */
const isCallable = (f: unknown): f is (this: unknown, ...args: unknown[]) => unknown => typeof f === 'function';

function rafPolyfill(this: RafHost | undefined): void {
  // `this` = objet global lorsque la fonction est appelée sans receveur (mode non strict de new Function).
  const g: RafHost = this ?? globalThis;
  if (!g.requestAnimationFrame) {
    if (g.setImmediate) {
      g.requestAnimationFrame = (cb: TimerHandler): unknown => {
        // Comme `g.setImmediate(cb)` : lu au moment de l'appel, TypeError s'il n'est plus une fonction.
        const setImmediateFn = g.setImmediate;
        if (!isCallable(setImmediateFn)) throw new TypeError('g.setImmediate is not a function');
        return setImmediateFn.call(g, cb);
      };
    } else {
      g.requestAnimationFrame = (cb: TimerHandler): number => setTimeout(cb, 0);
    }
  }
}

/** Résultat de Reflect.construct : toujours un objet. */
function constructed(v: unknown): object {
  if ((typeof v === 'object' && v !== null) || typeof v === 'function') return v;
  throw new TypeError('Reflect.construct : objet attendu.');
}

let shimInstalled = false;
function installCspSafeFunctionShim(): void {
  if (shimInstalled) return;
  shimInstalled = true;
  const NativeFunction = globalThis.Function;
  globalThis.Function = new Proxy(NativeFunction, {
    construct(target: FunctionConstructor, args: unknown[], newTarget: Function): object {
      const [source] = args;
      if (args.length === 1 && typeof source === 'string' && source.replace(/\s+/g, '') === RAF_POLYFILL) {
        return function (this: RafHost | undefined): void { return rafPolyfill.call(this === undefined ? globalThis : this); };
      }
      return constructed(Reflect.construct(target, args, newTarget));
    },
    apply(target: FunctionConstructor, thisArg: unknown, args: unknown[]): unknown {
      return Reflect.apply(target, thisArg, args);
    },
  });
}
