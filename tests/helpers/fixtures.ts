// Données de test partagées. Phrase BIP39 PUBLIQUE (vecteur de test standard « abandon … about ») et mot de passe
// de test : aucune valeur réelle. Ne jamais mettre ici de phrase ou de clé d'un vrai wallet.
export const TEST_PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
export const TEST_PASSWORD = 'mot-de-passe-de-test';
export const NETWORK = 'testnet-10';

export function resetStorage(): void {
  localStorage.clear();
}

/** Identifiant de transaction fictif (hex 32 octets) déterministe. */
export const txid = (n: number): string => n.toString(16).padStart(64, '0');

// Valeurs de référence relevées sur le code JavaScript d'origine (avant migration TypeScript) pour TEST_PHRASE.
export const GOLDEN = {
  accountXpub: 'kpub2JXpdok4yzBUdLiywgMbE36ixpEnffDhG31kJpRextvhpBQgBJVPcQJ7A99JryUvi8JNBcnzGoiu4qbGcvCfpY1T2RWndCaUjJqhwDSUNw8',
  receive: [
    'kaspatest:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9ssxd5s7gn',
    'kaspatest:qp6r0d88yj4fazlj057wc35245jfgs87n9jn6nahfg223996dfukvf8wm4lf9',
    'kaspatest:qrjld004k4aa5m4savjndusd56jk739pl5d90y6j4xuw2dyyjqrx6ux0ywmvj',
  ],
  change: [
    'kaspatest:qqnkyg4hha30lnjystpugz42yh3paurdylxfrsshk3jfstgy95elutmpy7vf5',
    'kaspatest:qzs0tzq7c6atuvu7zsu3g6ln9lxmqvcxgspn57rrkp5ttcgy88prckmzud45y',
    'kaspatest:qp5h6lzcxxszp22c48n00ajne5nsax9s3w7p26pg9rdrqgzsgrhrkpf0h6y43',
  ],
  receive0Spk: '201bacea84ca721c95d67ecace19bc499a77c03726bc8739af637bcd89abaaf058ac',
} as const;

/** Adresses étrangères au wallet de test (clé privée du vecteur de test public BIP-340 n° 1). */
export const FOREIGN = 'kaspatest:qr0lr4ml9fn3chekrqmjdkergxl93l4wrk3dankcgvjq776s9wn9jhtkdksae';
export const FOREIGN_MAINNET = 'kaspa:qr0lr4ml9fn3chekrqmjdkergxl93l4wrk3dankcgvjq776s9wn9jkdskewva';
