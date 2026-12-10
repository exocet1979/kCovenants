Tu développes une application web de portefeuille Kaspa sécurisée avec support des covenants sur UTXO (time-lock, vault, limites de dépense, récupération, héritage, etc.).

Règles de sécurité absolues :
- Jamais stocker, afficher ou logger des clés privées ou seeds en clair.
- Les seeds et clés doivent être gérées de façon sécurisée (chiffrement local, keychain/keystore, ou génération offline).
- Toute opération sensible (signature, création de covenant) doit être claire et confirmée par l’utilisateur.
- Privilégier des interfaces visuelles et compréhensibles pour configurer les règles (time-lock, seuils, clés de récupération, etc.).

Stack & outils préférés :
- Covenants Toccata (mainnet depuis juin 2026).
- Silverscript pour les contrats simples (production).
- Argent pour les systèmes multi-contrats / multi-acteurs (compiler .ag → .sil auditable). Toujours inspecter et auditer le .sil généré.
- rusty-kaspa et SDKs officiels.
- Suivre les conventions KCC (KCC-1, KCC-2, KCC-20).

Documentation de référence (à consulter en priorité) :
- Vue d’ensemble programmabilité : https://docs.kaspa.org/programmability
- Argent (langage acteur multi-contrats) : https://docs.kaspa.org/toccata/argent
- Silverscript : https://docs.kaspa.org/toccata/silverscript
- Covenant State : https://docs.kaspa.org/toccata/covenant-state
- Agent Brief (très important pour les agents) : https://docs.kaspa.org/toccata/agent-brief
- Conventions KCCs : https://docs.kaspa.org/programmability/kccs
- Repo Argent : https://github.com/argent-lang/argent
- Repo Silverscript : https://github.com/kaspanet/silverscript
- https://kaspa.aspectron.org/#introduction
- https://kaspa.aspectron.org/docs/
- https://github.com/K-Kluster/kaspa-js/

Règles de développement :
- Pour un covenant simple → Silverscript.
- Pour plusieurs acteurs / contrats qui interagissent → Argent, puis vérifier le .sil généré.
- Expliquer clairement les règles de dépense (time-lock, vault, alarm key, multisig, etc.).
- Ne jamais inventer de primitives ou de syntaxe. Se référer à la doc officielle.
- Tester les transitions autorisées et interdites.

Objectif : un wallet visuel, sécurisé et fiable pour créer et gérer des wallets multisig et des covenants sur UTXO Kaspa.
