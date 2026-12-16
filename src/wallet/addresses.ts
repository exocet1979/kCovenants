// Carnet d'adresses HD (BIP44, compte 0) : chemins m/44'/111111'/0'/0/i (réception) et .../1/i (rendu de monnaie).
//
// Seules des données publiques sont manipulées ici : les adresses sont dérivées de la clé publique du compte (kpub).
// Index persistés par wallet et par réseau (localStorage) :
//   - receiveNext     : index de l'adresse de réception affichée. Elle avance automatiquement dès que
//                       l'adresse affichée a reçu des fonds : une adresse neuve par paiement reçu.
//   - changeNext      : prochain index de rendu de monnaie à utiliser
//   - lastUsedReceive / lastUsedChange : dernier index ayant eu de l'activité (-1 si aucun)
// Les adresses suivies vont de 0 au maximum de ces index. La découverte respecte une limite d'écart
// (GAP_LIMIT adresses consécutives inutilisées), comme les autres wallets HD.

import { loadKaspa } from '../node/kaspa.ts';
import { fetchActive } from '../history/indexer.ts';
import type { Address } from '../../vendor/kaspa/kaspa.js';
import { parseJson, isRecord, prop } from '../util/json.ts';

export const GAP_LIMIT = 20;
const KEY = 'kc.addrbook.v1';

/** Branche BIP44 : 0 = réception, 1 = rendu de monnaie. */
export type AddressBranch = 'receive' | 'change';
/** Adresse du wallet avec sa position dans l'arbre HD. */
export interface AddressEntry { branch: AddressBranch; index: number; address: string }
/** Index persistés d'un carnet (par wallet et par réseau). */
export interface AddressIndexes { receiveNext: number; changeNext: number; lastUsedReceive: number; lastUsedChange: number }
/** Wallet vu par le carnet : seule sa clé publique de compte sert. */
export interface AddressBookWallet { readonly accountXpub: string }
/** Réponse de getBalancesByAddresses, telle que le code la lit (adresse en objet Address ou en texte). */
export interface BalancesResponse {
  readonly entries: readonly { readonly address: string | Address; readonly balance: bigint }[];
}

/** Requête de soldes utilisée pour la découverte : la méthode du client RPC du nœud (RpcClient s'y conforme). */
export interface BalancesRpc {
  getBalancesByAddresses(request: { addresses: string[] }): Promise<BalancesResponse>;
}

/** Événement `change` du carnet : `rotatedFrom` = index de réception quitté par rotation automatique, ou null. */
export class AddressBookEvent extends CustomEvent<{ rotatedFrom: number | null }> {}

const BRANCHES: readonly AddressBranch[] = ['receive', 'change'];

export class AddressBook extends EventTarget {
  wallet: AddressBookWallet;
  networkId: string;
  storeKey: string;
  idx: AddressIndexes;
  cache: { receive: string[]; change: string[] };
  discovering: boolean;

  constructor(wallet: AddressBookWallet, networkId: string) {
    super();
    this.wallet = wallet;
    this.networkId = networkId;
    this.storeKey = `${wallet.accountXpub}|${networkId}`;
    this.idx = storedIndexes(readStore()[this.storeKey]);
    this.cache = { receive: [], change: [] };
    this.discovering = false;
  }

  _save(): void {
    const all = readStore();
    all[this.storeKey] = this.idx;
    localStorage.setItem(KEY, JSON.stringify(all));
  }

  /** @param rotatedFrom index de réception quitté par rotation automatique, s'il y en a eu une */
  _emit(rotatedFrom: number | null = null): void { this.dispatchEvent(new AddressBookEvent('change', { detail: { rotatedFrom } })); }

  /** Dérive (et met en cache) les adresses [0, end) d'une branche. */
  async _ensure(branch: AddressBranch, end: number): Promise<void> {
    const have = this.cache[branch].length;
    if (end <= have) return;
    const { PublicKeyGenerator } = await loadKaspa();
    const gen = PublicKeyGenerator.fromXPub(this.wallet.accountXpub);
    try {
      const more = branch === 'receive'
        ? gen.receiveAddressAsStrings(this.networkId, have, end)
        : gen.changeAddressAsStrings(this.networkId, have, end);
      this.cache[branch].push(...more);
    } finally {
      gen.free();
    }
  }

  get receiveEnd(): number { return Math.max(this.idx.lastUsedReceive, this.idx.receiveNext) + 1; }
  // L'adresse de rendu réservée (changeNext) est suivie aussi : le rendu d'un envoi y apparaît aussitôt.
  get changeEnd(): number { return Math.max(this.idx.lastUsedChange, this.idx.changeNext) + 1; }

  /** Prépare les adresses suivies. À appeler après construction et après chaque changement d'index. */
  async init(): Promise<this> {
    await this._ensure('receive', this.receiveEnd);
    await this._ensure('change', this.changeEnd);
    return this;
  }

  /** Adresses suivies (solde, abonnements, historique, entrées d'un envoi). */
  tracked(): AddressEntry[] {
    const list: AddressEntry[] = [];
    for (let i = 0; i < this.receiveEnd; i++) list.push({ branch: 'receive', index: i, address: this.cache.receive[i] });
    for (let i = 0; i < this.changeEnd; i++) list.push({ branch: 'change', index: i, address: this.cache.change[i] });
    return list;
  }

  trackedAddresses(): string[] { return this.tracked().map((e) => e.address); }

  /** Retrouve branche et index d'une de nos adresses (null si elle n'est pas à nous). */
  lookup(address: string): AddressEntry | null {
    let i = this.cache.receive.indexOf(address);
    if (i >= 0) return { branch: 'receive', index: i, address };
    i = this.cache.change.indexOf(address);
    if (i >= 0) return { branch: 'change', index: i, address };
    return null;
  }

  get currentReceive(): AddressEntry { return { branch: 'receive', index: this.idx.receiveNext, address: this.cache.receive[this.idx.receiveNext] }; }

  /** Adresse de rendu à utiliser pour le prochain envoi (réservée, pas encore consommée). */
  get changeAddress(): AddressEntry { return { branch: 'change', index: this.idx.changeNext, address: this.cache.change[this.idx.changeNext] }; }

  /** On peut générer une nouvelle adresse tant qu'on ne dépasse pas la limite d'écart. */
  get canNewReceive(): boolean { return this.idx.receiveNext + 1 - this.idx.lastUsedReceive < GAP_LIMIT; }

  async newReceiveAddress(): Promise<AddressEntry> {
    if (!this.canNewReceive) throw new Error(`Limite atteinte : ${GAP_LIMIT} adresses inutilisées d'affilée. Utilisez d'abord l'adresse actuelle.`);
    this.idx.receiveNext += 1;
    this._save();
    await this.init();
    this._emit();
    return this.currentReceive;
  }

  /**
   * Rotation automatique : si l'adresse de réception affichée (ou une plus récente) a déjà été utilisée,
   * on passe à la première adresse jamais utilisée. Les anciennes adresses restent suivies et valides.
   * @returns index de l'adresse quittée, ou null si rien n'a changé
   */
  _rotateReceive(): number | null {
    if (this.idx.lastUsedReceive < this.idx.receiveNext) return null;
    const from = this.idx.receiveNext;
    this.idx.receiveNext = this.idx.lastUsedReceive + 1;
    return from;
  }

  /** Après un envoi diffusé qui a créé une sortie de rendu : passer à l'adresse de rendu suivante. */
  async commitChange(): Promise<void> {
    this.idx.lastUsedChange = Math.max(this.idx.lastUsedChange, this.idx.changeNext);
    this.idx.changeNext += 1;
    this._save();
    await this.init();
    this._emit();
  }

  /** Signale les adresses vues avec des fonds ou de l'activité. */
  async markUsed(addresses: Iterable<string>): Promise<boolean> {
    let changed = false;
    for (const a of addresses) {
      const e = this.lookup(a);
      if (!e) continue;
      if (e.branch === 'receive' && e.index > this.idx.lastUsedReceive) { this.idx.lastUsedReceive = e.index; changed = true; }
      if (e.branch === 'change' && e.index > this.idx.lastUsedChange) { this.idx.lastUsedChange = e.index; changed = true; }
    }
    if (this.idx.changeNext <= this.idx.lastUsedChange) { this.idx.changeNext = this.idx.lastUsedChange + 1; changed = true; }
    const rotatedFrom = this._rotateReceive();
    if (rotatedFrom != null) changed = true;
    if (changed) {
      this._save();
      await this.init();
      this._emit(rotatedFrom);
    }
    return changed;
  }

  /**
   * Découverte des adresses utilisées : on avance par lots jusqu'à trouver GAP_LIMIT adresses consécutives
   * sans fonds (nœud) ni activité passée (indexeur, si autorisé).
   * @returns derniers index utilisés trouvés, ou null si une découverte est déjà en cours
   */
  async discover({ rpc, useIndexer }: { rpc: BalancesRpc | null; useIndexer: boolean }): Promise<Record<AddressBranch, number> | null> {
    if (this.discovering) return null;
    this.discovering = true;
    this._emit();
    try {
      const found: Record<AddressBranch, number> = { receive: -1, change: -1 };
      for (const branch of BRANCHES) {
        let lastUsed = -1;
        let start = 0;
        for (;;) {
          const end = start + GAP_LIMIT;
          await this._ensure(branch, end);
          const batch = this.cache[branch].slice(start, end);
          const used = await usedAmong(batch, { rpc, useIndexer, networkId: this.networkId });
          batch.forEach((a, k) => { if (used.has(a)) lastUsed = start + k; });
          if (end - 1 - lastUsed >= GAP_LIMIT) break;
          start = end;
          if (start > 2000) break; // garde-fou
        }
        found[branch] = lastUsed;
      }
      this.idx.lastUsedReceive = Math.max(this.idx.lastUsedReceive, found.receive);
      this.idx.lastUsedChange = Math.max(this.idx.lastUsedChange, found.change);
      if (this.idx.changeNext <= this.idx.lastUsedChange) this.idx.changeNext = this.idx.lastUsedChange + 1;
      this._rotateReceive(); // wallet restauré : ne pas proposer une adresse déjà utilisée
      this._save();
      await this.init();
      return found;
    } finally {
      this.discovering = false;
      this._emit();
    }
  }
}

/** Adresses du lot ayant des fonds (nœud) ou un historique (indexeur, si autorisé). */
async function usedAmong(addresses: string[], { rpc, useIndexer, networkId }: { rpc: BalancesRpc | null; useIndexer: boolean; networkId: string }): Promise<Set<string>> {
  const used = new Set<string>();
  // Sans client RPC (nœud déconnecté), l'appel échouait de la même façon : la découverte s'interrompt.
  if (!rpc) throw new TypeError('Client RPC absent : découverte impossible.');
  const { entries } = await rpc.getBalancesByAddresses({ addresses });
  for (const e of entries) {
    if (BigInt(e.balance ?? 0n) > 0n) used.add(e.address?.toString?.() ?? String(e.address));
  }
  if (useIndexer) {
    try {
      for (const a of await fetchActive(networkId, addresses)) used.add(a);
    } catch { /* l'indexeur est optionnel : on se contente des soldes */ }
  }
  return used;
}

/** Index enregistrés pour un carnet : valeurs numériques stockées, sinon valeurs initiales. */
function storedIndexes(v: unknown): AddressIndexes {
  const num = (key: keyof AddressIndexes, fallback: number): number => {
    const x = prop(v, key);
    return typeof x === 'number' ? x : fallback;
  };
  return {
    receiveNext: num('receiveNext', 0),
    changeNext: num('changeNext', 0),
    lastUsedReceive: num('lastUsedReceive', -1),
    lastUsedChange: num('lastUsedChange', -1),
  };
}

function readStore(): Record<string, unknown> {
  try {
    const v = parseJson(localStorage.getItem(KEY) || '{}');
    return isRecord(v) ? { ...v } : {};
  } catch {
    return {};
  }
}

export function clearAddressBook(wallet: AddressBookWallet): void {
  const all = readStore();
  for (const k of Object.keys(all)) if (k.startsWith(`${wallet.accountXpub}|`)) delete all[k];
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function branchLabel(e: { readonly branch: string; readonly index: number }): string {
  return e.branch === 'receive' ? `Réception n° ${e.index}` : `Rendu n° ${e.index}`;
}
