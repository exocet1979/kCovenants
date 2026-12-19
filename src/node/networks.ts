// Réseaux Kaspa proposés par l'app. Identifiants et ports wRPC Borsh : rusty-kaspa v2.1.0,
// consensus/core/src/network.rs (default_borsh_rpc_port).

export interface Network {
  readonly id: string;
  readonly label: string;
  /** Port wRPC Borsh par défaut d'un nœud local. */
  readonly defaultPort: number;
  /** Les pièces de ce réseau ont une valeur réelle. */
  readonly real: boolean;
}

export const NETWORKS: readonly Network[] = [
  { id: 'mainnet', label: 'Mainnet', defaultPort: 17110, real: true },
  { id: 'testnet-10', label: 'Testnet 10', defaultPort: 17210, real: false },
];

export const networkById = (id: unknown): Network | undefined => NETWORKS.find((n) => n.id === id);

/** Nom affiché ; un identifiant inconnu est montré tel quel. */
export const networkLabel = (id: string | null | undefined): string => networkById(id)?.label ?? id ?? '—';

/** URL proposée par défaut pour « Mon nœud » : un nœud local du réseau. */
export const defaultNodeUrl = (id: string): string => `ws://127.0.0.1:${networkById(id)?.defaultPort ?? 17110}`;
