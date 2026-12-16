// Contexte commun aux écrans de covenants (time-lock, vault, limite, liste blanche, dead man switch).
// Ces écrans ne s'ouvrent qu'avec un wallet chargé : wallet et carnet sont alors présents. Les accesseurs
// ci-dessous lèvent, sinon, la même TypeError que l'accès direct d'origine à une propriété de null.
import type { RpcClient } from '../../vendor/kaspa/kaspa.js';
import type { AddressBook } from '../wallet/addresses.ts';
import type { SendConnection } from '../wallet/send.ts';

/** Wallet vu par les écrans de covenants : seule sa clé publique de compte sert. */
export interface CovenantWallet { readonly accountXpub: string }

/** Contexte lu à chaque étape : wallet, carnet, réseau, adresse n° 0 (clé du registre) et solde. */
export interface CovenantContext {
  readonly wallet: CovenantWallet | null;
  readonly book: AddressBook | null;
  readonly networkId: string;
  /** Adresse de réception n° 0 : identifiant stable du wallet dans le registre. */
  readonly address: string | null;
  /** Solde disponible (sompi). */
  readonly balance: bigint;
}

const nullRead = (key: string): TypeError => new TypeError(`Cannot read properties of null (reading '${key}')`);

/** Wallet du contexte (présent dès qu'un écran de covenant est ouvert). */
export function walletOf(c: CovenantContext): CovenantWallet {
  if (!c.wallet) throw nullRead('accountXpub');
  return c.wallet;
}

/** Carnet d'adresses du contexte (présent dès qu'un écran de covenant est ouvert). */
export function bookOf(c: CovenantContext): AddressBook {
  if (!c.book) throw nullRead('currentReceive');
  return c.book;
}

/** `connection.rpc`, pour appeler `method` : TypeError si le client n'existe pas encore (jamais connecté). */
export function rpcFor(connection: SendConnection, method: string): RpcClient {
  const rpc = connection.rpc;
  if (!rpc) throw nullRead(method);
  return rpc;
}
