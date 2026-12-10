# silverscript-wasm

Enveloppe WASM du compilateur Silverscript officiel, utilisée par kCovenants pour compiler les
contrats (`src/covenants/*.sil`) dans le navigateur avec les paramètres de chaque utilisateur.

Fonctions exposées : `compileContract`, `contractBytecode`, `p2shEntrySigScript`, `compilerVersion`.
Voir `vendor/silverscript/VERSION.md` pour la commande de build.
