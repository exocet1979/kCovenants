import { Status } from '../node/connection.js';

export const STATUS_META = {
  [Status.IDLE]:       { label: 'Hors ligne',          tone: 'off' },
  [Status.LOADING]:    { label: 'Chargement du SDK…',  tone: 'busy' },
  [Status.CONNECTING]: { label: 'Connexion…',          tone: 'busy' },
  [Status.VERIFYING]:  { label: 'Vérification…',       tone: 'busy' },
  [Status.CONNECTED]:  { label: 'Connecté',            tone: 'ok' },
  [Status.UNSYNCED]:   { label: 'Non synchronisé',     tone: 'warn' },
  [Status.ERROR]:      { label: 'Erreur',              tone: 'err' },
};

export function formatInt(v) {
  if (v === null || v === undefined) return '—';
  return BigInt(v).toLocaleString('fr-FR');
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
