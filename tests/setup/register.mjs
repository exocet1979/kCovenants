// Préchargé par `node --import` avant les tests : reproduit dans Node ce que Vite fournit au navigateur.
//   - `fichier?raw` : contenu texte du fichier (sources Silverscript .sil) ;
//   - `fichier?url` : ici, les OCTETS du fichier, que l'initialisation wasm-bindgen accepte à la place d'une URL
//                     (Node ne sait pas faire `fetch` d'un fichier local) ;
//   - `localStorage` : stockage en mémoire, remis à zéro par chaque test qui en a besoin.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';

registerHooks({
  resolve(specifier, context, next) {
    const m = /^(.*)\?(raw|url)$/.exec(specifier);
    if (!m) return next(specifier, context);
    const base = next(m[1], context);
    return { url: `${base.url}?${m[2]}`, format: 'module', shortCircuit: true };
  },
  load(url, context, next) {
    const m = /^(file:.*)\?(raw|url)$/.exec(url);
    if (!m) return next(url, context);
    const file = new URL(m[1]);
    const source = m[2] === 'raw'
      ? `export default ${JSON.stringify(readFileSync(file, 'utf8'))};`
      : `import { readFileSync } from 'node:fs'; export default readFileSync(new URL(${JSON.stringify(m[1])}));`;
    return { format: 'module', source, shortCircuit: true };
  },
});

class MemoryStorage {
  #m = new Map();
  get length() { return this.#m.size; }
  key(i) { return [...this.#m.keys()][i] ?? null; }
  getItem(k) { return this.#m.has(String(k)) ? this.#m.get(String(k)) : null; }
  setItem(k, v) { this.#m.set(String(k), String(v)); }
  removeItem(k) { this.#m.delete(String(k)); }
  clear() { this.#m.clear(); }
}
Object.defineProperty(globalThis, 'localStorage', { value: new MemoryStorage(), configurable: true, writable: true });
