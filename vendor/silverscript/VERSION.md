# Compilateur Silverscript (WASM)

Construit à partir du dépôt officiel https://github.com/kaspanet/silverscript,
commit `7eb04634bfbae5350c1808efc7e34c4efa7f93af` (silverscript 1.0.2), via l'enveloppe
minimale `tools/silverscript-wasm` (aucune logique de compilation ajoutée : appels directs à
`compile_to_sil_abi_artifact_with_options`, `encode_contract_entry_sig_script` et
`ScriptBuilder::add_data` de kaspa-txscript 2.2.0).

Reconstruire (PowerShell). `--remap-path-prefix` retire du binaire les chemins locaux de la machine de build
(dossier utilisateur), que Rust inscrit sinon dans les messages d'erreur internes ; le bytecode produit est identique :

    cd tools/silverscript-wasm
    $env:RUSTFLAGS = "--remap-path-prefix=$HOME=~"
    wasm-pack build --release --target web --out-dir ../../vendor/silverscript --out-name silverscript --no-pack
    Remove-Item ../../vendor/silverscript/.gitignore   # créé par wasm-pack, il ignorerait tout le dossier

Contrôle : `strings vendor/silverscript/silverscript_bg.wasm | grep -i users` ne doit rien renvoyer.

Outils utilisés : rustc 1.100.0, wasm-pack 0.15.1.
