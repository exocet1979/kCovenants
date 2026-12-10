import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    // Le code de liaison wasm-bindgen du SDK Kaspa vérifie le NOM des classes JS
    // (ex. « object constructor `e` does not match expected class `Resolver` »).
    // La minification renomme les classes et casse ces vérifications en production :
    // on désactive donc la minification JS. (Le WASM, qui pèse l'essentiel, n'est pas concerné.)
    minify: false,
  },
});
