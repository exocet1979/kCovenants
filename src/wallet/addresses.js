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

export const GAP_LIMIT = 20;
const KEY = 'kc.addrbook.v1';

export class AddressBook extends EventTarget {
  constructor(wallet, networkId) {
    super();
    this.wallet = wallet;
    this.networkId = networkId;
    this.storeKey = `${wallet.accountXpub}|${networkId}`;
    this.idx = { receiveNext: 0, changeNext: 0, lastUsedReceive: -1, lastUsedChange: -1, ...readStore()[this.storeKey] };
    this.cache = { receive: [], change: [] };
    this.discovering = false;
  }

  _save() {
    const all = readStore();
    all[this.storeKey] = this.idx;
    localStorage.setItem(KEY, JSON.stringify(all));
  }

  /** @param {number|null} rotatedFrom index de réception quitté par rotation automatique, s'il y en a eu une */
  _emit(rotatedFrom = null) { this.dispatchEvent(new CustomEvent('change', { detail: { rotatedFrom } })); }

  /** Dérive (et met en cache) les adresses [0, end) d'une branche. */
  async _ensure(branch, end) {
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

  get receiveEnd() { return Math.max(this.idx.lastUsedReceive, this.idx.receiveNext) + 1; }
  // L'adresse de rendu réservée (changeNext) est suivie aussi : le rendu d'un envoi y apparaît aussitôt.
  get changeEnd() { return Math.max(this.idx.lastUsedChange, this.idx.changeNext) + 1; }

  /** Prépare les adresses suivies. À appeler après construction et après chaque changement d'index. */
  async init() {
    await this._ensure('receive', this.receiveEnd);
    await this._ensure('change', this.changeEnd);
    return this;
  }

  /** Adresses suivies (solde, abonnements, historique, entrées d'un envoi). */
  tracked() {
    const list = [];
    for (let i = 0; i < this.receiveEnd; i++) list.push({ branch: 'receive', index: i, address: this.cache.receive[i] });
    for (let i = 0; i < this.changeEnd; i++) list.push({ branch: 'change', index: i, address: this.cache.change[i] });
    return list;
  }

  trackedAddresses() { return this.tracked().map((e) => e.address); }

  /** Retrouve branche et index d'une de nos adresses (null si elle n'est pas à nous). */
  lookup(address) {
    let i = this.cache.receive.indexOf(address);
    if (i >= 0) return { branch: 'receive', index: i, address };
    i = this.cache.change.indexOf(address);
    if (i >= 0) return { branch: 'change', index: i, address };
    return null;
  }

  get currentReceive() { return { branch: 'receive', index: this.idx.receiveNext, address: this.cache.receive[this.idx.receiveNext] }; }

  /** Adresse de rendu à utiliser pour le prochain envoi (réservée, pas encore consommée). */
  get changeAddress() { return { branch: 'change', index: this.idx.changeNext, address: this.cache.change[this.idx.changeNext] }; }

  /** On peut générer une nouvelle adresse tant qu'on ne dépasse pas la limite d'écart. */
  get canNewReceive() { return this.idx.receiveNext + 1 - this.idx.lastUsedReceive < GAP_LIMIT; }

  async newReceiveAddress() {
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
   * @returns {number|null} index de l'adresse quittée, ou null si rien n'a changé
   */
  _rotateReceive() {
    if (this.idx.lastUsedReceive < this.idx.receiveNext) return null;
    const from = this.idx.receiveNext;
    this.idx.receiveNext = this.idx.lastUsedReceive + 1;
    return from;
  }

  /** Après un envoi diffusé qui a créé une sortie de rendu : passer à l'adresse de rendu suivante. */
  async commitChange() {
    this.idx.lastUsedChange = Math.max(this.idx.lastUsedChange, this.idx.changeNext);
    this.idx.changeNext += 1;
    this._save();
    await this.init();
    this._emit();
  }

  /** Signale les adresses vues avec des fonds ou de l'activité. */
  async markUsed(addresses) {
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
   * @returns {Promise<{ receive: number, change: number }>} derniers index utilisés trouvés
   */
  async discover({ rpc, useIndexer }) {
    if (this.discovering) return null;
    this.discovering = true;
    this._emit();
    try {
      const found = {};
      for (const branch of ['receive', 'change']) {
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
async function usedAmong(addresses, { rpc, useIndexer, networkId }) {
  const used = new Set();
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

function readStore() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

export function clearAddressBook(wallet) {
  const all = readStore();
  for (const k of Object.keys(all)) if (k.startsWith(`${wallet.accountXpub}|`)) delete all[k];
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function branchLabel(e) {
  return e.branch === 'receive' ? `Réception n° ${e.index}` : `Rendu n° ${e.index}`;
}
