// Affichage du Covenant ID (KIP-20) dans les fiches et récapitulatifs de covenants. Données publiques uniquement.

import { escapeHtml } from './status.ts';
import { versionOf, lineagesOf, CID_VERSION } from '../covenants/kip20.ts';

/** Fiche de covenant enregistrée : Covenant ID posé au dépôt (version 2). */
export interface CovenantIdRecord {
  readonly covenantId?: string | null;
}

const short = (id: string): string => `${id.slice(0, 10)}…${id.slice(-6)}`;

/** Lignes <dt>/<dd> « Contrat » + « Covenant ID » d'une fiche, à partir des UTXO actuelles du contrat. */
export function covenantIdRows(record: CovenantIdRecord, entries: Iterable<unknown> | null): string {
  if (versionOf(record) !== CID_VERSION) {
    return '<dt>Contrat</dt><dd>Version 1 · sans Covenant ID</dd>';
  }
  const rows = ['<dt>Contrat</dt><dd>Version 2 · Covenant ID (KIP-20)</dd>'];
  if (!entries) return rows.join('');
  const { ids, external } = lineagesOf(entries);
  if (ids.length === 1) {
    rows.push(`<dt>Covenant ID</dt><dd class="mono small" title="${escapeHtml(ids[0])}">${escapeHtml(short(ids[0]))}</dd>`);
  } else if (ids.length > 1) {
    rows.push(`<dt>Covenant IDs</dt><dd class="small" title="${escapeHtml(ids.join('\n'))}">${ids.length} lignées (un par dépôt)</dd>`);
  } else if (record.covenantId) {
    rows.push(`<dt>Covenant ID</dt><dd class="mono small" title="${escapeHtml(record.covenantId)}">${escapeHtml(short(record.covenantId))}</dd>`);
  }
  if (external) rows.push(`<dt>Hors lignée</dt><dd class="small">${external} dépôt${external > 1 ? 's' : ''} reçu${external > 1 ? 's' : ''} d’un autre wallet</dd>`);
  return rows.join('');
}

/** Ligne du récapitulatif de création : le Covenant ID que créera la transaction de dépôt. */
export function genesisRow(plan: CovenantIdRecord | null | undefined): string {
  if (!plan?.covenantId) return '';
  return `<dt>Covenant ID</dt><dd class="mono small" title="${escapeHtml(plan.covenantId)}">${escapeHtml(short(plan.covenantId))}</dd>`;
}

/** Paragraphe d'explication, affiché à la création. */
export const GENESIS_HINT = '<p class="hint">Le dépôt crée un <strong>Covenant ID</strong> (KIP-20) : une identité vérifiée par le réseau, '
  + 'que seules les dépenses autorisées par le contrat peuvent transmettre. Les fonds envoyés plus tard depuis un autre wallet '
  + 'restent protégés par les mêmes règles, mais sans Covenant ID.</p>';

/** Ligne de l'écran « créé » : le Covenant ID effectivement créé. */
export function doneRow(res: CovenantIdRecord | null | undefined): string {
  if (!res?.covenantId) return '';
  return `<div class="field"><span class="muted">Covenant ID</span><div class="address mono small">${escapeHtml(res.covenantId)}</div></div>`;
}
