import { Status } from '../node/connection.ts';
import type { ConnectionStatus } from '../node/connection.ts';

/** Teinte de l'indicateur d'état (classes CSS). */
export type StatusTone = 'off' | 'busy' | 'ok' | 'warn' | 'err';

export const STATUS_META: Readonly<Record<ConnectionStatus, { label: string; tone: StatusTone }>> = {
  [Status.IDLE]:       { label: 'Hors ligne',          tone: 'off' },
  [Status.LOADING]:    { label: 'Chargement du SDK…',  tone: 'busy' },
  [Status.CONNECTING]: { label: 'Connexion…',          tone: 'busy' },
  [Status.VERIFYING]:  { label: 'Vérification…',       tone: 'busy' },
  [Status.CONNECTED]:  { label: 'Connecté',            tone: 'ok' },
  [Status.UNSYNCED]:   { label: 'Non synchronisé',     tone: 'warn' },
  [Status.ERROR]:      { label: 'Erreur',              tone: 'err' },
};

export function formatInt(v: bigint | number | string | null | undefined): string {
  if (v === null || v === undefined) return '—';
  return BigInt(v).toLocaleString('fr-FR');
}

const HTML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);
}
