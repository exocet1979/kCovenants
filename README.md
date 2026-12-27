# kCovenants

Wallet web Kaspa visuel (design inspiré de Kaspium) avec, à terme, la création et la gestion de covenants UTXO (Toccata).

## État actuel

- Interface de base : accueil (solde, Envoyer / Recevoir, covenants, transactions) et écran **Nœud**.
- **Deux réseaux, mainnet et testnet-10** : Réglages → Réseau, ou l'écran Nœud (`src/ui/network-screen.ts`). Passer sur mainnet demande une confirmation, car les KAS y sont réels. Chaque réseau a ses adresses, son solde, son historique, ses covenants et son nœud personnalisé ; testnet-10 est le réseau par défaut.
- Connexion à un nœud du réseau choisi via wRPC (Borsh), avec le SDK WASM officiel `rusty-kaspa` v2.1.0 (`vendor/kaspa`, voir `VERSION.md`) :
  - **Nœud public** : choisi par le `Resolver` officiel ;
  - **Mon nœud** : URL `ws://` / `wss://` (ports par défaut : `17110` sur mainnet, `17210` sur testnet-10).

La connexion n'est déclarée « Connecté » que si :
1. le WebSocket est ouvert ;
2. `getServerInfo()` répond ;
3. le `networkId` annoncé par le nœud est bien celui choisi (sinon la connexion est refusée et fermée) ;
4. le nœud est synchronisé (`isSynced`), sinon l'état est « Non synchronisé ».

Le score DAA virtuel est suivi en direct (`subscribeVirtualDaaScoreChanged`), et un bouton **Ping** mesure la latence.

## Création de wallet

Parcours en 5 étapes (menu « Créer un wallet » de l'accueil) :
1. avertissements à cocher ;
2. phrase BIP39 de 24 mots générée par le SDK, masquée jusqu'au clic « afficher », non copiable, retirée de la page dès l'étape suivante ;
3. vérification de 3 mots tirés au hasard ;
4. mot de passe (10 caractères minimum, robustesse contrôlée) ;
5. récapitulatif et confirmation explicite.

Stockage local (`localStorage`, clé `kc.wallets.v2`), pour chaque wallet :
- phrase **chiffrée** : AES-256-GCM, clé PBKDF2-SHA256 à 600 000 itérations, sel et IV aléatoires (`src/wallet/vault-crypto.js`). Après chiffrement, l'app vérifie qu'elle peut déchiffrer la phrase avant d'écrire quoi que ce soit ;
- clé publique étendue du compte (`kpub`, chemin `m/44'/111111'/0'`) : publique, elle sert à dériver les adresses de réception sans mot de passe.

Jamais stockés ni journalisés : la phrase en clair, le seed, le xprv et les clés privées.

Limite connue : en JavaScript, une chaîne ne peut pas être effacée de la mémoire de façon garantie. La phrase n'existe donc en mémoire que pendant le parcours de création.

Un wallet se supprime depuis le menu ; il faut taper « SUPPRIMER » pour confirmer.

## Plusieurs wallets

- L'appareil peut contenir jusqu'à 20 wallets ; un seul est **actif**. Touchez le nom du wallet en haut de l'écran (ou menu → « Wallets ») pour passer de l'un à l'autre, en créer un ou en importer un, et renommer le wallet actif.
- Chaque wallet a sa propre phrase chiffrée et **son propre mot de passe**. Le changement de wallet ne déchiffre rien et ne demande pas de mot de passe ; la signature, elle, demande celui du wallet actif. Le mot de passe d'un autre wallet est refusé, et chaque clé dérivée est vérifiée contre l'adresse attendue avant de signer.
- Les adresses, les covenants (time-locks, vaults, limites) et l'historique sont rangés par wallet : changer de wallet change le solde, la liste des covenants et l'historique affichés.
- Un même wallet (même phrase) ne peut pas être ajouté deux fois.
- La suppression ne concerne que le wallet actif ; le suivant de la liste devient actif.
- Migration : un wallet enregistré par une version précédente (`kc.wallet.v1`) est repris automatiquement dans la liste au premier chargement, puis l'ancienne clé est retirée.

## Import de wallet

Bouton « Importer » de l'accueil (`src/ui/import-wallet.js`) :
1. avertissements (appareil de confiance, hameçonnage) ;
2. saisie de 12 ou 24 mots, masqués par défaut. On peut coller la phrase entière dans la première case : elle est répartie automatiquement et le nombre de mots est détecté. La phrase est validée par le SDK (orthographe et somme de contrôle BIP39) ;
3. aperçu : adresse n° 0 et soldes lus sur le nœud pour 20 adresses de réception et 20 de rendu. Le solde affiché est le total trouvé, toutes adresses confondues ;
4. mot de passe (étape commune avec la création : `src/ui/password-step.js`) ;
5. confirmation explicite, puis chiffrement (même coffre que la création, `origin: 'imported'`).

Après création ou import, l'app demande au navigateur un stockage persistant (`navigator.storage.persist()`). Le stockage local d'un navigateur peut quand même être effacé : **la phrase papier reste la seule sauvegarde fiable.**

## Adresses (wallet HD multi-adresses)

Le wallet suit le standard BIP44 : adresses de réception `m/44'/111111'/0'/0/i` et adresses de rendu de monnaie `m/44'/111111'/0'/1/i` (`src/wallet/addresses.js`, `src/ui/addresses.js`).

- **Découverte** : à la connexion, l'app cherche les adresses déjà utilisées. Elle avance jusqu'à trouver 20 adresses consécutives sans fonds (lus sur le nœud) ni historique (lu sur l'indexeur, si celui-ci est activé). On peut relancer la recherche depuis l'écran Adresses.
- **Recevoir, rotation automatique** : dès que l'adresse de réception affichée reçoit des fonds, le wallet passe à la suivante, jamais utilisée. Si l'écran Recevoir est ouvert, il affiche la nouvelle adresse avec un avertissement. Une adresse neuve par paiement reçu évite qu'un observateur relie vos paiements entre eux. Les anciennes adresses restent valides, suivies et comptées dans le solde. Après une restauration, la découverte reprend à la première adresse jamais utilisée. Testé sur testnet : 0,5 TKAS reçus sur l'adresse n° 0, écran ouvert, rotation immédiate vers la n° 1 ; puis 0,3 TKAS sur la n° 1, écran fermé, rotation vers la n° 2, conservée après rechargement.
- **Barre supérieure** : sous le nom du wallet, l'adresse affichée est l'adresse de réception actuelle (elle suit la rotation), plus l'adresse n° 0 qui sert d'identifiant interne et de clé des covenants.
- **Nouvelle adresse** : le bouton génère aussi manuellement l'adresse suivante. Au plus 20 adresses inutilisées d'affilée, pour qu'une restauration ailleurs les retrouve toutes.
- **Rendu de monnaie** : chaque envoi utilise une adresse de rendu neuve (déjà le cas avant).
- **Écran Adresses** : liste des adresses suivies, avec le solde de chacune, la réception actuelle et le prochain rendu.
- Seules des données publiques sont manipulées : les adresses sont dérivées de la clé publique du compte. Les index sont enregistrés localement (`kc.addrbook.v1`).

## Covenants : time-lock

Le premier covenant est un **coffre à déverrouillage différé** (`src/covenants/timelock.sil`, Silverscript) :

```
contract TimeLock(pubkey owner, temporal unlockAt) {
    entry unlock(sig ownerSig) {
        require(tx.time >= unlockAt);
        require(checkSig(ownerSig, owner));
    }
}
```

- **Règle** : avant `unlockAt`, personne ne peut dépenser les fonds, pas même le propriétaire. Après, seule la clé `owner` peut les dépenser. `owner` est la clé publique de l'adresse de réception n° 0.
- **Compilation** : le compilateur Silverscript officiel tourne dans le navigateur en WASM (`vendor/silverscript`, construit par `tools/silverscript-wasm`). Le contrat est compilé avec les paramètres de chaque utilisateur, puis payé en P2SH.
- **Audit du bytecode généré** : vérification du tag de dispatch KCC-01 de `unlock`, contrôle de la taille de la signature (65 octets), `unlockAt` ≥ `LOCK_TIME_THRESHOLD`, `OP_CHECKLOCKTIMEVERIFY`, puis `OP_CHECKSIG` avec la clé du propriétaire. Un tag inconnu mène à `OP_RETURN`.
- **Déblocage** : la transaction porte `lockTime = unlockAt` et `sequence = 0`. Le nœud ne l'accepte que lorsque le temps médian passé du réseau dépasse `unlockAt`.
- **Sauvegarde** : l'adresse du contrat dépend de la date exacte. L'app propose une sauvegarde JSON publique (paramètres, adresse, source), indispensable avec la phrase si le navigateur est effacé.
- **Tests sur testnet-10** :

  | Tentative | Résultat |
  | --- | --- |
  | Déblocage avant l'échéance | refusé : `input #0 is not finalized` |
  | Contournement avec `lockTime = 0` | refusé par le script : `Unsatisfied lock time` |
  | Mauvaise clé après l'échéance | refusé : `script ran, but verification failed` |
  | Bonne clé après l'échéance | accepté |

## Covenants : vault avec clé de récupération

Un **vault** protège des fonds contre le vol de la clé du wallet (`src/covenants/vault.sil`, Silverscript, un seul contrat à état) :

```
contract RecoveryVault(pubkey owner, pubkey recovery, int delayDaa, int maxFee, bool initUnvaulting) {
    bool unvaulting = initUnvaulting;
    entry unvault(sig ownerSig)  { !unvaulting ; signature owner ;
                                   sortie i = ce contrat avec unvaulting = true, valeur ≥ entrée i − maxFee }
    entry complete(sig ownerSig) { unvaulting ; this.ageDaa ≥ delayDaa ; signature owner }
    entry recover(sig recoverySig) { signature recovery }
}
```

- **Deux adresses, mêmes paramètres** : « au coffre » (`unvaulting = false`) et « retrait en cours » (`unvaulting = true`). Le bytecode des deux états ne diffère que par l'octet d'état ; l'app le vérifie à chaque compilation.
- **Retrait en deux temps** : la clé du wallet (adresse de réception n° 0) lance le retrait, qui ne peut aller que vers le même contrat en phase « retrait en cours » (`validateOutputState`). Chaque entrée est appariée à la sortie de même index, ce qui empêche de détourner une partie des fonds quand plusieurs dépôts sont retirés ensemble. Après le délai d'opposition (verrou relatif `this.ageDaa`, CSV ; 10 DAA ≈ 1 s), elle finalise vers l'adresse de son choix.
- **Récupération** : la clé de récupération, l'adresse de réception n° 0 d'un **autre** wallet, peut à tout moment déplacer les fonds des deux phases. C'est la parade si la clé du wallet est volée : le voleur doit lui aussi lancer un retrait et attendre le délai.
- **Frais** : plafond de 0,01 KAS par entrée pour le lancement du retrait. Le minimum de testnet-10 est de 100 sompi/gramme, et une entrée de vault pèse environ 1 970 g, soit environ 0,002 KAS.
- **Robustesse** : le lancement du retrait ignore les dépôts de moins de 0,1 KAS, pour qu'une poussière envoyée à l'adresse publique ne bloque pas les retraits. Chaque opération prend au plus 40 entrées, les plus grosses d'abord, dans un ordre déterministe. La récupération traite en priorité les fonds en retrait.
- **Sauvegarde** : un JSON public (paramètres, adresses, source). Le wallet de récupération l'importe pour surveiller le vault (alerte « retrait en cours ») et récupérer les fonds. À l'import, l'app recompile le contrat et vérifie les deux adresses.
- **Audit du bytecode** : tags de dispatch KCC-01 des trois entrées, contrôle de la taille des signatures (65 octets), lecture de l'état, `OP_CHECKSIG` avec la bonne clé dans chaque branche, contrôle de la valeur et du `scriptPubKey` P2SH du successeur (`OP_TXOUTPUTSPK`, BLAKE2b du redeem script avec le nouvel état), `OP_CHECKSEQUENCEVERIFY` borné à `[0, 2^32)`. Un tag inconnu mène à `OP_RETURN`.
- **Tests sur testnet-10** (délai de 600 DAA) :

  | Tentative | Résultat |
  | --- | --- |
  | Finaliser directement depuis le coffre | refusé : `script ran, but verification failed` |
  | Lancer un retrait vers l'adresse d'un attaquant | refusé par le script |
  | Lancer un retrait en détournant 1 TKAS vers une autre sortie | refusé par le script |
  | Lancer un retrait avec des frais au-delà du plafond | refusé par le script |
  | Lancer un retrait signé par la clé de récupération | refusé par le script |
  | Récupérer avec la clé du wallet, ou avec une clé tierce | refusé par le script |
  | Relancer un retrait depuis la phase « retrait » | refusé par le script |
  | Finaliser avant le délai | refusé : `sequence locks conditions was not met` |
  | Finaliser avec `sequence = 0` ou trop courte | refusé : `Unsatisfied lock time` (CSV) |
  | Finaliser après le délai avec la clé de récupération, ou une clé tierce | refusé par le script |
  | Lancer un retrait (1 entrée, puis 2 entrées dans la même transaction) | accepté |
  | Récupérer pendant un retrait en cours | accepté |
  | Récupérer depuis le coffre | accepté |
  | Finaliser après le délai (2 entrées) | accepté |
  | Interface : créer, lancer un retrait, finaliser après 10 min ; importer la sauvegarde dans le wallet de récupération (version falsifiée refusée), puis récupérer | accepté |

## Covenants : limite de dépense

Contrat Silverscript [`src/covenants/limit.sil`](src/covenants/limit.sil) (`SpendingLimit`, sans état, 153 octets compilés), payé en P2SH et compilé dans le navigateur par le compilateur officiel.

- **Dépense plafonnée** : la clé du wallet (adresse de réception n° 0) peut faire sortir au plus `maxPerPeriod`, frais compris, vers l'adresse de son choix. Si l'entrée dépasse le plafond, la sortie de même index doit revenir au même contrat (même `scriptPubKey`) avec au moins `valeur − plafond`.
- **Une fois par période** : l'UTXO dépensée doit avoir au moins `periodDaa` d'âge (`this.ageDaa`, CSV). Le reste renvoyé au contrat est une nouvelle UTXO, dont l'âge repart de zéro : une période non utilisée ne se cumule pas.
- **Récupération** : la clé de récupération, l'adresse de réception n° 0 d'un **autre** wallet, sort tous les fonds sans plafond et à tout moment. Si la clé du wallet est volée, le voleur ne peut prendre que le plafond d'une période.
- **Plafond par dépôt** : chaque UTXO du contrat a son propre plafond. Un second dépôt ajoute donc un second plafond par période. La fiche affiche le nombre de dépôts séparés.
- **Montants minimaux** : 0,2 KAS pour le plafond, le reste et le montant reçu. Au-dessous, la masse de stockage (KIP-9) rend les frais disproportionnés : sur testnet-10, à 100 sompi/g, un retrait de 0,5 TKAS avec reste coûte environ 0,02 TKAS.
- **Sauvegarde** : un JSON public. Le wallet de récupération l'importe ; l'app recompile le contrat et vérifie l'adresse.
- **Audit du bytecode** : tags de dispatch KCC-01 des deux entrées, contrôle de la taille des signatures (65 octets), `OP_CHECKSEQUENCEVERIFY` borné à `[0, 2^32)`, `OP_CHECKSIG` avec la bonne clé dans chaque branche. Si `valeur − plafond > 0`, la branche de retrait compare `OP_TXOUTPUTSPK(i)` à `OP_TXINPUTSPK(i)` et `OP_TXOUTPUTAMOUNT(i)` à `valeur − plafond`. Un tag inconnu mène à `OP_RETURN`.
- **Tests sur testnet-10** (plafond de 0,5 TKAS, période de 600 DAA) :

  | Tentative | Résultat |
  | --- | --- |
  | Retirer avant la fin de la période | refusé : `sequence locks conditions was not met` |
  | Retirer 0,6 TKAS (plafond dépassé) | refusé : `script ran, but verification failed` |
  | Envoyer le reste à une autre adresse que le contrat | refusé par le script |
  | Renvoyer le reste au contrat, mais à un autre index de sortie | refusé par le script |
  | Retirer avec la clé de récupération, ou avec une clé tierce | refusé par le script |
  | Retirer avec `sequence` trop courte (contournement du verrou) | refusé : `Unsatisfied lock time` (CSV) |
  | Récupérer avec la clé du wallet, ou avec une clé tierce | refusé par le script |
  | Retirer de nouveau depuis le reste, dans la même période | refusé : `sequence locks conditions was not met` |
  | Retirer le plafond vers une adresse tierce, reste au contrat | accepté |
  | Retirer en entier un dépôt égal au plafond | accepté |
  | Retirer de nouveau après la période | accepté |
  | Récupérer un reste encore « jeune » (sans attendre la période) | accepté |
  | Interface : créer, retirer après 10 min vers une adresse tierce ; importer la sauvegarde dans le wallet de récupération (version falsifiée refusée), puis récupérer | accepté |

## Covenants : liste blanche

Contrat Silverscript [`src/covenants/whitelist.sil`](src/covenants/whitelist.sil) (`Whitelist`, sans état, environ 1 000 octets compilés), payé en P2SH et compilé dans le navigateur par le compilateur officiel.

- **Destinations fixées à la création** : de 1 à 3 adresses (P2PK Schnorr, P2PK ECDSA ou P2SH), inscrites dans le contrat sous forme de `scriptPubKey` complets. Un emplacement inutilisé reprend la première destination. Chaque destination peut porter un nom, stocké localement : il n'entre pas dans le contrat.
- **Paiement** (clé du wallet) : chaque sortie de la transaction doit aller vers une destination autorisée ou revenir au contrat (rendu). La transaction compte au plus 8 entrées et 4 sorties ; ces bornes sont vérifiées explicitement avant les boucles `for`. Il n'y a ni plafond de montant ni délai.
- **Frais plafonnés** : total des sorties ≥ total des entrées − `maxFee`. Le plafond est de 0,5 KAS : le minimum est de 100 sompi/g sur mainnet comme sur testnet (rusty-kaspa v2.1.0). Sans ce contrôle, la clé du wallet pourrait brûler les fonds en frais.
- **Récupération** : la clé de récupération, l'adresse de réception n° 0 d'un **autre** wallet, sort tous les fonds vers n'importe quelle adresse, à tout moment. C'est aussi la seule façon de changer la liste : récupérer les fonds, puis recréer une liste.
- **Protections de l'interface** : une destination ou une clé de récupération qui appartient au wallet lui-même est refusée, car le voleur de la clé pourrait y envoyer les fonds puis les dépenser librement.
- **Limite connue** : un voleur de la clé du wallet peut enchaîner des paiements vers le contrat lui-même, chacun coûtant jusqu'à `maxFee`. Ces frais vont aux mineurs, pas à lui. La clé de récupération sert alors à retirer le reste.
- **Sauvegarde** : un JSON public. Le wallet de récupération l'importe ; l'app vérifie chaque destination (adresse et `scriptPubKey`), recompile le contrat et vérifie l'adresse.
- **Audit du bytecode** : tags de dispatch KCC-01 des deux entrées ; contrôle de la taille des signatures (65 octets) ; `OP_CHECKSIG` avec la bonne clé dans chaque branche ; `OP_TXINPUTCOUNT ≤ 8` et `OP_TXOUTPUTCOUNT ≤ 4`. Les 4 itérations de sorties comparent chacune `OP_TXOUTPUTSPK(k)` au script du contrat (`OP_TXINPUTSPK` de l'entrée active) et aux 3 destinations, puis additionnent `OP_TXOUTPUTAMOUNT`. Les 8 itérations d'entrées additionnent `OP_TXINPUTAMOUNT`. La comparaison finale porte sur `maxFee`. Un tag inconnu mène à `OP_RETURN`.
- **Tests sur testnet-10** (destinations : une adresse P2PK et une adresse P2SH ; contrat de test avec un plafond de frais de 0,1 TKAS, puis l'interface avec le plafond définitif de 0,5 TKAS) :

  | Tentative | Résultat |
  | --- | --- |
  | Payer une adresse hors liste | refusé : `script ran, but verification failed` |
  | Payer une destination, rendu vers une adresse hors liste | refusé par le script |
  | Frais au-delà du plafond (fonds brûlés en frais) | refusé par le script |
  | Payer avec la clé de récupération, ou avec une clé tierce | refusé par le script |
  | Transaction à 5 sorties (au-delà de la borne) | refusé par le script |
  | Récupérer avec la clé du wallet, ou avec une clé tierce | refusé par le script |
  | Deux entrées du contrat, la seconde sortie vers une adresse hors liste | refusé par le script |
  | Payer une destination P2PK avec deux entrées, rendu au contrat | accepté |
  | Payer une destination P2SH, rendu au contrat | accepté |
  | « Tout envoyer » (deux dépôts, sans rendu) | accepté |
  | Récupérer avec la clé de récupération | accepté |
  | Interface : créer (destination ou clé de récupération du wallet lui-même refusée), payer une destination ; importer la sauvegarde dans le wallet de récupération (deux versions falsifiées refusées), puis récupérer | accepté |

## Covenants : dead man switch

Contrat Silverscript [`src/covenants/deadman.sil`](src/covenants/deadman.sil) (`DeadManSwitch`, sans état, 125 octets compilés), payé en P2SH et compilé dans le navigateur par le compilateur officiel.

- **Propriétaire** (clé du wallet, entrée `spend`) : dépense à tout moment, vers n'importe quelle adresse. Tant qu'il est là, il garde le contrôle total.
- **Signe de vie** (« Je suis toujours là ») : le propriétaire renvoie toutes les UTXO du contrat vers le contrat lui-même (40 au plus par transaction). Les nouvelles UTXO ont un âge nul : l'échéance repart d'une période complète. Le rendu d'un retrait partiel est aussi une nouvelle UTXO.
- **Bénéficiaire** (clé de réception n° 0 d'un **autre** wallet, entrée `claim`) : il ne peut dépenser une UTXO que si elle a au moins `inactivityDaa` de score DAA d'âge (`this.ageDaa`, verrou relatif CSV ; la transaction porte `sequence = inactivityDaa`). Destination libre.
- **Périodes proposées** : 3 mois, 6 mois, 1 an, et 10 min pour tester. Le maximum est d'environ 13 ans (seuil `< 2³²` imposé par le compilateur, à 10 DAA/s).
- **Chaque dépôt a sa propre échéance** : un dépôt récent n'est réclamable qu'une période après ce dépôt. L'échéance affichée est celle de l'UTXO la plus ancienne. Après l'échéance, le propriétaire peut encore agir tant que le bénéficiaire n'a pas réclamé.
- **Alertes** : la ligne du contrat passe en alerte quand il reste moins de 20 % de la période (propriétaire), ou quand des fonds sont réclamables (bénéficiaire). Il n'y a pas de notification hors de l'app : le propriétaire doit l'ouvrir régulièrement.
- **Protections de l'interface** : un bénéficiaire qui appartient au wallet lui-même est refusé.
- **Sauvegarde** : un JSON public, à transmettre au bénéficiaire, qui l'importe ; l'app recompile le contrat et vérifie l'adresse.
- **Audit du bytecode** : tags de dispatch KCC-01 des deux entrées ; contrôle de la taille des signatures (65 octets) ; `spend` : `OP_CHECKSIG` avec la clé owner ; `claim` : borne `0 ≤ inactivityDaa < 2³²` (`OP_WITHIN`), `OP_CHECKSEQUENCEVERIFY`, puis `OP_CHECKSIG` avec la clé heir. Un tag inconnu mène à `OP_RETURN`.
- **Tests sur testnet-10** (contrat de test avec une période de 600 DAA, puis l'interface avec 10 min) :

  | Tentative | Résultat |
  | --- | --- |
  | Réclamer avant l'échéance (`sequence = 600`) | refusé : `sequence locks` non satisfaits |
  | Réclamer avant l'échéance (`sequence = 0`) | refusé par le script (`Unsat`) |
  | Dépenser (`spend`) avec la clé du bénéficiaire, ou avec une clé tierce | refusé par le script |
  | Réclamer après l'échéance avec la clé du propriétaire, ou avec une clé tierce | refusé par le script |
  | Réclamer après l'échéance avec `sequence = 0` | refusé par le script (`Unsat`) |
  | Réclamer le rendu « jeune » d'un retrait, puis l'UTXO issue d'un signe de vie | refusé : `sequence locks` non satisfaits |
  | Retrait partiel du propriétaire, rendu au contrat | accepté |
  | Signe de vie après l'échéance (deux UTXO consolidées) | accepté |
  | Réclamer avec la clé du bénéficiaire, une période après le signe de vie | accepté |
  | Interface : créer (bénéficiaire du wallet lui-même refusé), signe de vie ; importer la sauvegarde dans le wallet du bénéficiaire (version falsifiée refusée), puis réclamer | accepté |

## Solde

Le solde affiché est le total de toutes les adresses suivies du wallet (`src/wallet/balance.js`) :
- il est lu avec `getBalanceByAddress`, ce qui demande un nœud avec index UTXO ;
- il se met à jour en direct grâce à `subscribeUtxosChanged` : à chaque notification, le solde est relu sur le nœud ;
- les abonnements sont refaits à chaque reconnexion ;
- hors ligne, le dernier solde connu reste affiché en grisé, avec son heure ;
- les montants sont calculés en BigInt (1 KAS = 10^8 sompi), sans perte de précision. L'unité affichée est TKAS sur testnet.

## Envoi

L'envoi peut utiliser les fonds de toutes les adresses du wallet. La monnaie revient sur une adresse de rendu dédiée, qui n'est jamais réutilisée après un envoi (`src/wallet/send.js`, `src/ui/send.js`). Un envoi vers l'adresse de rendu réservée est refusé.
1. **Saisie** : adresse (le préfixe doit correspondre au réseau), montant (8 décimales max) ou « Max », palier de frais tiré de `getFeeEstimate`.
2. **Récapitulatif** : les transactions sont construites sans signature par le `Generator` du SDK. Le récapitulatif est calculé à partir de leurs **sorties réelles** : chaque sortie doit aller au destinataire ou à notre adresse, sinon l'envoi est bloqué. En « Max », les frais sont déduits du montant reçu.
3. **Mot de passe → signature → diffusion** : les transactions sont reconstruites à partir des UTXO actuels. Si le montant reçu diffère ou si les frais augmentent, rien n'est signé et le récapitulatif doit être revu. Le mot de passe déchiffre la phrase, puis la clé de chaque adresse dont des fonds sont dépensés est dérivée. L'app vérifie que chaque clé correspond bien à son adresse avant de signer. Les clés sont libérées juste après la signature.

Note CSP : le SDK évalue un polyfill `requestAnimationFrame` avec `new Function`. Plutôt que d'autoriser `unsafe-eval`, `src/node/kaspa.js` remplace **uniquement ce texte exact** par une fonction équivalente. Toute autre évaluation reste bloquée.

## Cours du KAS

Sous le solde, l'app affiche le cours du KAS en dollars US et, sur mainnet, la valeur du solde (`src/wallet/price.js`). Sur testnet, elle indique que les TKAS n'ont pas de valeur.
- **Sources** : `api.kaspa.org/info/price`, puis CoinGecko en secours. La requête ne contient ni adresse ni montant, et part sans cookies ni referrer.
- **Rafraîchissement** : toutes les minutes tant que la page est visible. En cas d'échec, la dernière valeur reste affichée, avec son heure si elle a plus de 5 minutes.
- **Validation** : un cours qui n'est pas un nombre positif plausible est ignoré.
- Le cours sert **uniquement à l'affichage**. Il n'intervient dans aucun calcul de transaction ni de covenant.

## Historique

Un nœud Kaspa ne fournit pas l'historique d'une adresse (`src/history/`).
- **Indexeur public** (activé par défaut, désactivable dans le menu) : `api-tn10.kaspa.org`, avec l'endpoint `full-transactions-page` (pagination par date, entrées résolues en mode `light`). L'indexeur voit l'adresse demandée. Les requêtes partent sans cookies ni referrer. Les montants sont lus en BigInt directement depuis le texte JSON, pour ne perdre aucune précision au-delà de 2^53.
- **Historique local** : les envois faits depuis l'app (données publiques uniquement). C'est la seule source quand l'indexeur est désactivé. Un envoi pas encore indexé s'affiche « En attente ».
- L'historique est relu quand le solde change, ou après un envoi.
- Chaque transaction a sa fiche : statut, date, frais, effet sur le solde, contrepartie, identifiant et lien vers `explorer-tn10.kaspa.org`.
- Les données de l'indexeur servent **uniquement à l'affichage**, jamais à une décision de signature. L'envoi s'appuie sur les UTXO lus sur le nœud.

## Audit de sécurité (décembre 2026)

Points vérifiés, sans faille trouvée :
- **Secrets** : la phrase n'est stockée que chiffrée (AES-256-GCM, PBKDF2-SHA256 600 000 itérations). Aucun secret dans les journaux, l'URL ou les sauvegardes de covenant. Chaque clé dérivée est comparée à son adresse avant de signer.
- **Injection (XSS)** : toutes les données externes (nœud, indexeur, fichiers de sauvegarde, messages d'erreur) passent par `escapeHtml` ou `textContent`. La CSP interdit tout script tiers et `eval`.
- **En-têtes** : HSTS, `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`.
- **Nœud** : le réseau annoncé est vérifié. Un nœud qui mentirait sur les UTXO ne peut pas détourner de fonds, car la signature engage les montants et scripts réels des entrées.
- **Covenants** : chaque contrat est recompilé et comparé à son adresse avant toute signature. Les imports de sauvegarde vérifient le code source, l'adresse et le rôle du wallet.
- **Dépendances** : `npm audit` ne trouve aucune vulnérabilité. Les SDK embarqués ont une provenance documentée (`vendor/*/VERSION.md`).

Corrections apportées :
- **Frais proposés par le nœud** : un nœud public défaillant ou malveillant pouvait proposer un taux de frais aberrant. Les taux non numériques, nuls, négatifs ou supérieurs à 10 000 sompi/g sont désormais écartés ; si aucun n'est valable, l'opération est bloquée (`src/wallet/send.js`).
- **Coffre chiffré** : les paramètres relus depuis le stockage sont bornés (itérations entre 600 000 et 10 millions, hachage SHA-256, sel de 16 octets, IV de 12 octets). Un coffre affaibli ou piégé est refusé (`src/wallet/vault-crypto.js`).
- **Signatures de covenant** : seul le type SIGHASH_ALL est accepté. Une signature qui n'engagerait pas toute la transaction est refusée avant diffusion (`src/covenants/vault.js`, `src/covenants/timelock.js`).

Vérification sur testnet-10 après corrections, par l'interface : création d'une liste blanche de 1,5 TKAS (`319219e9…`), paiement de 0,5 TKAS vers la destination avec rendu au contrat (`0f080419…`), puis « Tout envoyer » (`4f063b5b…`). Les trois transactions sont acceptées par le réseau.

Transitions interdites, testées sur testnet-10 après corrections, avec des transactions construites à la main (14 décembre 2026). Chaque refus vient du réseau : « script ran, but verification failed » quand le contrat refuse, ou un refus de verrou temporel (relatif ou absolu) par le consensus.

| Covenant | Refusé (comme attendu) | Accepté (contrôle) |
|---|---|---|
| Liste blanche | paiement hors liste ; rendu détourné ; frais 0,55 > plafond 0,5 ; paiement signé par la clé de récupération ou une clé étrangère ; récupération signée par le propriétaire ou une clé étrangère | paiement avec rendu au contrat ; récupération |
| Vault | retrait direct sans phase d'attente ; unvault avec frais 0,02 > 0,01 ; « complete » depuis l'état « au coffre » (dépôt mûr inclus) ; unvault signé par la clé de récupération ; récupération signée par le propriétaire ; « complete » avant le délai (séquence 600 ou 0) ; second unvault ; récupération par une clé étrangère | unvault ; récupération en phase d'attente et « au coffre » |
| Limite | retrait sans verrou relatif ; retrait de tout le contrat ; reste renvoyé insuffisant, à un autre index ou à une autre adresse ; retrait par une clé étrangère ; récupération signée par le propriétaire ; second retrait avant la période | retrait de 0,2 avec reste au contrat ; récupération |
| Dead man switch | réclamation sans verrou relatif ou avant l'échéance ; dépense « propriétaire » signée par le bénéficiaire ou une clé étrangère ; réclamation après l'échéance signée par une clé étrangère ou par le propriétaire | réclamation par le bénéficiaire après l'échéance |
| Time-lock | déblocage avant la date (lockTime futur, ou passé mais antérieur à la date) ; contournement par une entrée finale, avant et après la date ; déblocage par une clé étrangère | déblocage par le propriétaire après la date (deux fois) |

Bilan : 37 transitions interdites refusées, 10 opérations légitimes acceptées, aucun écart.

Limites connues, inhérentes à un wallet web : un ordinateur compromis (extension malveillante, logiciel espion) peut lire le mot de passe au moment de la saisie ; l'indexeur public voit les adresses consultées (désactivable dans le menu).

## Conformité KCC (conventions Kaspa)

Référence : [kaspanet/kccs](https://github.com/kaspanet/kccs) (KCC-1 et KCC-2 au statut Final, commit `1ed87ae`). KCC-20 (jetons fongibles) ne s'applique pas : l'app ne gère que des KAS.

**KCC-1 (byte layouts et ABI)**, vérifié sur les cinq contrats :

| Point KCC-1 | Résultat |
|---|---|
| §3.5.1 Tags de dispatch = `BLAKE3(FunctionSignature)[0:4]`, distincts | conformes : `unlock(sig)=3f64dcc7`, `unvault(sig)=a7f34235`, `complete(sig)=698b5ca9`, `recover(sig)=926fea0e`, `withdraw(sig)=80344ff1`, `pay(sig)=6d66d856`, `spend(sig)=bf4a1660`, `claim(sig)=dd9ab092` |
| §3.6 Script de signature `PushMinimal(sig) ‖ OP_DATA_4 tag ‖ PushMinimal(R)`, push-only | conforme (codec officiel `encode_contract_entry_sig_script`) |
| §3.6 Enveloppe P2SH v0 `OP_BLAKE2B OP_DATA_32 Blake2b(R) OP_EQUAL` | conforme (identique au SDK) |
| §3.7 État : vault `bool unvaulting` en `PushExplicit` (`01 00` / `01 01`), plage 1+2 ; autres contrats sans état (0+0) | conforme |
| §3.7.3 Hash de template | conforme (égal à celui du compilateur) |
| §3.7.5 Continuation : « retrait en cours » = `prefix ‖ EncodeState(true) ‖ suffix` de « au coffre » | conforme |
| §3.8 Rôles leader / delegator, §3.9 éléments virtuels | sans objet : contrats à un seul acteur, sans état externe (les Covenant ID KIP-20 sont décrits ci-dessous) |

**KCC-2 (schémas d'autorité)** : chaque rôle (owner, recovery, heir) utilise le schéma **fixe `0x00` p2pk-schnorr/v1**. La valeur est une clé publique x-only de 32 octets, et l'approbation est `checkSig` avec une signature SIGHASH_ALL, soit le contrôle minimal de KCC-2 §2.2. Les octets réservés `0x05`–`0x7f` et les schémas personnalisés sont refusés.

**Changements apportés pour la conformité** :
- `src/covenants/kcc1.js` : primitives KCC-1 indépendantes du compilateur (BLAKE3, BLAKE2b-256, PushMinimal / PushExplicit, encodage et décodage canoniques d'état, hash de template, continuation, enveloppe P2SH, vérification d'un programme et d'un script de signature).
- `src/covenants/kcc2.js` : registre des schémas d'autorité, valeurs et contrôles de longueur.
- `src/covenants/specs.js` : Program ABI déclaré de chaque contrat (entrées, état, racines immuables typées, autorités KCC-2).
- `src/covenants/program.js` : couche commune par laquelle passent les cinq contrats. Rien n'est déposé ni signé si le programme, l'enveloppe P2SH, les autorités ou le script de signature s'écartent de KCC-1 / KCC-2.
- Le vault ne s'appuie plus sur des octets codés en dur (`6b01…`) : la transition `unvault` est vérifiée comme continuation KCC-1.
- Les sauvegardes contiennent un champ `abi` (KCC-1 + KCC-2) : entrées et tags, layout d'état, hash de template, scripts publics, autorités. Un wallet, un indexeur ou un explorer peut ainsi décoder les dépenses sans le code de l'app. À l'import, un `abi` présent doit correspondre au contrat recompilé ; les anciennes sauvegardes sans `abi` restent acceptées.

**Contrôle** : `node tools/kcc-conformance.mjs` rejoue 114 vecteurs officiels KCC-1 / KCC-2 (copiés dans `tools/kcc-vectors/`, licence CC0). Il vérifie aussi en 64 points les contrats compilés : tags, scripts de signature, P2SH comparé au SDK, état, template, continuation du vault et autorités. Le BLAKE3 multi-chunk est contrôlé contre le compilateur Rust.

Testé sur testnet-10 après refactorisation (15 décembre 2026), avec le vault :
- dépôt de 0,5 TKAS (`7690fd4e…`) ;
- `unvault` signé par owner (`d4a5f6c8…`) ;
- `recover` signé par une clé étrangère : refusé par le réseau ;
- `recover` signé par la clé de récupération : accepté (`8708de5a…`).

## Covenant ID (KIP-20)

Chaque covenant créé par l'app porte un **Covenant ID** (KIP-20). C'est un identifiant de 32 octets que le consensus attache aux UTXO du contrat et transmet d'une dépense à la suivante. Il permet de reconnaître une **lignée** : les fonds déposés par l'app et leurs suites (retrait en cours du vault, reste d'une limite, rendu d'une liste blanche, signe de vie d'un dead man switch). Une copie qui utiliserait le même script n'a pas cet identifiant. Personne ne peut fabriquer l'ID d'une lignée existante : le nœud refuse une sortie qui en revendique un sans l'autorisation de l'entrée qui le porte.

**Versions de contrat.** Les règles KIP-20 font partie du script. Les ajouter change donc l'adresse du contrat :
- **version 1** : contrats d'origine (`*.sil`), sans Covenant ID. Les covenants déjà créés restent en version 1 et fonctionnent comme avant ;
- **version 2** : `*.cid.sil` (même ABI, mêmes tags et même état que la version 1, plus les règles de lignée). Tout nouveau covenant est créé en version 2.

La version est enregistrée dans la fiche et dans la sauvegarde (`contractVersion`). À l'import, elle est déduite du code source, qui doit correspondre exactement à l'une des deux versions. Une sauvegarde dont la version annoncée ne correspond pas est refusée.

**Création (genèse).** Le dépôt initial d'un covenant version 2 est une transaction version 1 dont la sortie 0 est liée à un nouvel ID, calculé par le consensus à partir de l'outpoint de la première entrée et des sorties autorisées. L'ID est affiché au récapitulatif avant signature, puis à la fin et dans le détail du covenant. Chaque dépôt fait par l'app crée sa propre lignée.

**Règles de dépense ajoutées** (vérifiées par le script ; `OpAuthOutputCount` / `OpAuthOutputIdx` / `OpInputCovenantId` / `OpOutputCovenantId`, builtins officiels de Silverscript) :

| Contrat | Entrée | Règle |
|---|---|---|
| Time-lock | `unlock` | aucune sortie ne garde l'ID (fin de lignée) |
| Vault | `unvault` | la sortie de même rang garde l'ID de l'entrée, et c'est la seule sortie liée. Un UTXO sans ID reste sans ID |
| Vault | `complete`, `recover` | fin de lignée |
| Limite | `withdraw` | le reste (sortie 0) garde l'ID, et rien d'autre ne le porte |
| Limite | `recover` | fin de lignée |
| Liste blanche | `pay` | seules les sorties renvoyées au contrat (le rendu) peuvent garder l'ID. Un destinataire autorisé ne le reçoit jamais |
| Liste blanche | `recover` | fin de lignée |
| Dead man switch | `spend` (signe de vie, retrait) | au plus une sortie garde l'ID : celle renvoyée au contrat |
| Dead man switch | `claim` | fin de lignée |

**Dépôts sans ID.** Un envoi au contrat depuis un autre wallet (transaction classique) crée un UTXO **sans** Covenant ID. Il reste protégé par toutes les règles du contrat et peut être dépensé normalement. Le détail du covenant compte ces dépôts à part.

**Transactions version 1 et frais.** Les dépenses d'un covenant version 2 sont des transactions version 1 : chaque entrée déclare un `compute_budget` à la place du nombre de sig ops. Une signature coûte 100 000 unités de script ; le budget est de 10 par entrée, 11 pour `pay` de la liste blanche. Les frais suivent la masse retenue par le nœud : le maximum de la masse de calcul (taille, scripts de sortie, 100 g par unité de budget) et de la masse transitoire normalisée. On n'utilise pas `calculateTransactionMass` du SDK, qui pour une transaction version 1 renvoie la masse de stockage (KIP-9) et surestimait les frais d'environ 30 fois. La genèse compare plusieurs sélections d'entrées et garde la moins chère. Elle refuse un rendu dont la masse de stockage dépasserait la limite d'un bloc.

**Contrôle** : `node tools/kcc-conformance.mjs` vérifie les deux versions de chaque contrat : mêmes tags, même plage d'état, règles de lignée et budget déclarés pour chaque entrée. La sauvegarde d'un covenant version 2 ajoute une section `kip20` à son `abi` (version de contrat et de transaction, règles de lignée, budgets).

Testé sur testnet-10 (15 décembre 2026) :
- Vault :
  - genèse ;
  - `unvault` (même ID sur le retrait en cours) ;
  - `complete` ;
  - dépôt externe sans ID suivi de `unvault` (sans ID) ;
  - `recover`.
- Limite :
  - genèse ;
  - `withdraw` (le reste garde l'ID) ;
  - `recover`.
- Dead man switch :
  - genèse ;
  - signe de vie (même ID) ;
  - retrait partiel (le rendu garde l'ID) ;
  - `claim` par l'héritier.
- Liste blanche :
  - genèse ;
  - `pay` (le rendu garde l'ID) ;
  - `pay` à deux entrées (lignée + dépôt externe) ;
  - `recover`.
- Time-lock : genèse puis `unlock`.
- Vault version 1 (non-régression) : dépôt, `unvault`, `recover`.

Les transitions interdites ont toutes été refusées par le réseau :
- dépense sans lier le reste ;
- ID transmis à la destination ou à une autre adresse ;
- deux sorties liées ;
- sortie liée dans `recover`, `claim` ou `unlock` ;
- ID inventé (refusé par le consensus) ;
- mauvaise clé ;
- destination hors liste blanche ;
- budget insuffisant.

## App iOS (Capacitor)

Le même code web est emballé dans une app iOS par [Capacitor](https://capacitorjs.com) 9.2.0 (`capacitor.config.json`, dossier `ios/`). L'app charge les fichiers de `dist` depuis l'appareil, sans serveur. Aucun module Capacitor n'est importé par le code web : `src/platform.ts` détecte l'app par le pont natif (`window.Capacitor`).

- **Face ID** : une clé d'accès (WebAuthn) est liée au domaine du site et ne fonctionne pas depuis `capacitor://localhost`. L'app utilise donc le trousseau de l'iPhone (`ios/App/App/KCBiometricPlugin.swift`) : un secret aléatoire de 32 octets par wallet, qu'iOS ne livre qu'après Face ID / Touch ID, déchiffre le mot de passe gardé chiffré par le code web. Pas de repli sur le code de l'iPhone, pas de synchronisation iCloud ni de sauvegarde, et secret perdu si un visage ou une empreinte est ajouté ou retiré (il faut alors réactiver Face ID avec le mot de passe).
- **Journaux** : `loggingBehavior: none`, car le pont de Capacitor écrirait sinon les réponses natives dans la console d'un build de développement. Seul l'autotest du simulateur le réactive, avec des données jetables.
- **Caméra** : `NSCameraUsageDescription` (Info.plist) pour lire les QR codes.
- **Mode Isolement** : comme Safari, l'app doit être exclue du Mode Isolement pour que WebAssembly fonctionne.

GitHub Actions (`.github/workflows/ios.yml`, sur un Mac de GitHub, image `xcode-27`, Xcode 27.2) :
1. à chaque push sur `main` ou `capacitor-ios` : `npm test`, compilation pour le simulateur, puis lancement de l'app sur un simulateur iPhone avec un autotest (`src/selftest.ts`, présent seulement dans ce build) : WebCrypto, SDK Kaspa, compilateur Silverscript, connexion à un nœud testnet. Le journal et une capture sont joints au run ;
2. à la demande (*Run workflow*, case « TestFlight ») : archive signée et envoi sur TestFlight. Il faut un compte Apple Developer, l'app créée dans App Store Connect avec l'identifiant `io.github.exocet1979.kcovenants`, et quatre secrets du dépôt : `APPLE_TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8` (clé API App Store Connect, contenu du fichier `.p8`). La clé doit avoir le rôle Admin : l'app est archivée sans signature, puis signée à l'export avec le certificat de distribution géré par Apple. Tant que le workflow n'est pas sur `main`, le bouton *Run workflow* n'apparaît pas ; lancer `gh workflow run ios.yml --ref capacitor-ios -f testflight=true`.

En local (Mac) : `npm run ios:sync`, puis ouvrir `ios/App/App.xcodeproj` dans Xcode.

## En ligne

- Application : https://k-covenants.vercel.app (Vercel, redéployée à chaque push sur `main`)
- Code : https://github.com/exocet1979/kCovenants
- En-têtes de sécurité définis dans `vercel.json` (CSP, `frame-ancestors 'none'`, `no-referrer`, `nosniff`).
- La minification JS est désactivée (`vite.config.js`), car le code de liaison wasm-bindgen du SDK vérifie le nom des classes.
- Les wallets restent dans le navigateur de chaque appareil : sur un nouvel appareil, il faut réimporter le wallet avec la phrase.

## Lancer

```powershell
npm install
npm run dev
```

Puis ouvrir http://localhost:5173. Pour tester le build de production en local : `npm run build` puis `npm run preview` (port 4173).

## Structure

- `src/node/kaspa.js` : chargement unique du SDK WASM.
- `src/node/connection.js` : `NodeConnection` (connexion, vérification, reconnexion, abonnements).
- `src/ui/` : écrans (accueil, nœud).
- `src/wallet/` : génération, dérivation, chiffrement et stockage du wallet.
- `src/covenants/` : contrats Silverscript (`*.sil`), leur logique de transaction, et la couche de conformité KCC (`kcc1.js`, `kcc2.js`, `specs.js`, `program.js`).
- `tools/kcc-conformance.mjs` : contrôle de conformité KCC-1 / KCC-2 (vecteurs officiels dans `tools/kcc-vectors/`).
- `src/settings.js` : préférences non sensibles.
