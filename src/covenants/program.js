// Couche commune « programme de covenant » : compilation, vérification KCC-1 / KCC-2, scripts de signature, ABI.
//
// Tous les contrats passent par ici, si bien que RIEN n'est déposé ni signé sans que :
//   - le programme compilé ait été vérifié selon KCC-1 (tags de dispatch recalculés et distincts, layout d'état
//     décodé canoniquement, hash de template recalculé, programme sans état => state = 0/0) ;
//   - l'enveloppe P2SH du SDK officiel soit identique à celle recalculée selon KCC-1 §3.6 (version 0) ;
//   - chaque valeur d'autorité (owner, recovery, heir) ait le type et la longueur exigés par son schéma KCC-2 ;
//   - chaque script de signature ait exactement la forme KCC-1 §3.6 :
//       PushMinimal(sig) || OP_DATA_4 dispatch_tag || PushMinimal(R)   (uniquement des pushes).
// Toute anomalie lève une erreur et bloque l'opération.

import { loadKaspa } from '../node/kaspa.js';
import { loadSilver } from './silver.js';
import { verifyProgram, verifySigScript, bytesToHex } from './kcc1.ts';
import { schemeOf, checkAuthorityValue } from './kcc2.js';
import { SendError } from '../wallet/send.js';
import { CID_VERSION } from './kip20.js';

export const COMPILER = 'kaspanet/silverscript@7eb04634bfbae5350c1808efc7e34c4efa7f93af';
export const SIG_LEN = 65; // KCC-1 `sig` : 64 octets Schnorr + 1 octet de sighash

const verified = new Map(); // artefact JSON -> programme vérifié (l'artefact est déterministe pour des paramètres donnés)

/** Programme vérifié KCC-1 d'un artefact (mis en cache). */
export function programOf(spec, artifact) {
  const key = `${spec.contract}\n${artifact}`;
  let p = verified.get(key);
  if (!p) {
    p = verifyProgram(artifact, spec.contract, { state: spec.state });
    const declared = Object.keys(spec.entries).sort().join(',');
    if (p.entries.map((e) => e.name).sort().join(',') !== declared) throw new Error('KCC-1 : entrées du programme différentes de l’ABI déclarée.');
    for (const e of p.entries) {
      if (e.params.length !== 1 || e.params[0].type !== 'sig') throw new Error(`KCC-1 : signature d’entrée inattendue (${e.signature}).`);
    }
    if (verified.size > 64) verified.clear();
    verified.set(key, p);
  }
  return p;
}

/** Valeur (hex ou nombre) d'un argument de constructeur au format ABI du compilateur. */
const argValue = (a) => (a.kind === 'bytes' ? bytesToHex(a.value) : a.value);

/**
 * Compile un contrat, vérifie le programme (KCC-1) et ses autorités (KCC-2), et calcule son adresse P2SH.
 * `ctorArgs` suit l'ordre du constructeur : d'abord les racines immuables déclarées dans `spec.immutables`,
 * puis, pour un contrat à état, la valeur initiale de l'état.
 */
export async function compileProgram(spec, source, ctorArgs, networkId) {
  if (ctorArgs.length !== spec.immutables.length + spec.state.length) throw new Error('ABI : nombre de paramètres incorrect.');
  const immutables = spec.immutables.map((d, i) => ({ ...d, value: argValue(ctorArgs[i]) }));
  for (const a of spec.authorities) {
    const imm = immutables.find((d) => d.name === a.value);
    if (!imm) throw new Error(`KCC-2 : valeur du rôle ${a.role} introuvable.`);
    if (schemeOf(a.scheme).valueType !== imm.type) throw new Error(`KCC-2 : type de la valeur du rôle ${a.role} incompatible avec son schéma.`);
    checkAuthorityValue(a.scheme, imm.value);
  }

  const silver = await loadSilver();
  const artifact = silver.compileContract(source, JSON.stringify(ctorArgs));
  const program = programOf(spec, artifact);

  const { payToScriptHashScript, addressFromScriptPublicKey } = await loadKaspa();
  const spk = payToScriptHashScript(program.program);
  if (Number(spk.version) !== 0 || String(spk.script).toLowerCase() !== program.p2sh.script) {
    throw new Error('KCC-1 : l’enveloppe P2SH ne correspond pas au programme. Opération bloquée.');
  }
  const address = addressFromScriptPublicKey(spk, networkId)?.toString();
  if (!address) throw new Error('Adresse du contrat impossible à calculer.');
  return { artifact, redeemHex: program.programHex, address, program, immutables };
}

/** Script de signature KCC-1 vérifié pour appeler `entryName` avec une signature de 65 octets. */
export async function entrySigScript(spec, artifact, entryName, sigBytes) {
  if (!Object.hasOwn(spec.entries, entryName)) throw new Error(`Entrée ${entryName} inconnue.`);
  const sig = Array.from(sigBytes);
  if (sig.length !== SIG_LEN) throw new Error('Signature de taille inattendue.');
  const program = programOf(spec, artifact);
  const silver = await loadSilver();
  const script = silver.p2shEntrySigScript(artifact, spec.contract, entryName, JSON.stringify([{ kind: 'bytes', value: sig }]));
  verifySigScript(script, program, entryName, 1);
  return bytesToHex(script);
}

/** Script de signature de même taille qu'un vrai, pour estimer la masse avant de signer. */
export const placeholderSigScript = (spec, artifact, entryName) => entrySigScript(spec, artifact, entryName, new Array(SIG_LEN).fill(0));

/**
 * Program ABI publiable (KCC-1 + KCC-2) : de quoi construire et décoder les invocations sans le code de l'app.
 * @param {object} spec        déclaration statique (specs.js)
 * @param {Array<{ address: string, program: object, immutables: object[] }>} builds  une compilation par état
 */
export function programAbi(spec, builds, version = 1) {
  const [first] = builds;
  const p = first.program;
  const value = (name) => first.immutables.find((d) => d.name === name)?.value;
  const kip20 = version === CID_VERSION ? {
    kip20: {
      contract_version: version,
      transaction_version: 1,
      genesis: 'chaque dépôt fait par l’app : sortie 0 liée à l’entrée 0, covenant_id = KIP-20 covenant_id(outpoint de l’entrée 0, [sortie 0])',
      entrypoints: Object.entries(spec.lineage).map(([name, lineage]) => ({ name, lineage, compute_budget: spec.budget[name] })),
      lineage_rules: {
        continue: 'la sortie de même index est la seule sortie autorisée par l’entrée et porte son covenant_id (aucune si l’entrée n’en a pas)',
        change: 'toute sortie autorisée par l’entrée revient à ce même contrat',
        terminal: 'aucune sortie autorisée par l’entrée (fin de la lignée)',
      },
    },
  } : {};
  return {
    conventions: version === CID_VERSION ? ['KCC-1', 'KCC-2', 'KIP-20'] : ['KCC-1', 'KCC-2'],
    compiler: COMPILER,
    contract: spec.contract,
    kcc1: {
      entrypoints: p.entries.map((e) => ({ name: e.name, signature: e.signature, dispatch_tag: e.tag, arguments: e.params })),
      state: { start: p.state.span.start, len: p.state.span.len, fields: spec.state },
      template_hash: p.template.hash,
      immutables: first.immutables.map(({ name, type, annotation, value: v }) => ({ name, type, annotation, value: v })),
      instances: builds.map((b) => ({
        address: b.address,
        state: Object.fromEntries(spec.state.map((f, i) => [f.name, b.program.state.values[i]])),
        script_public_key: { version: 0, script: b.program.p2sh.script },
        redeem_script: b.program.programHex,
      })),
    },
    kcc2: {
      authorities: spec.authorities.map((a) => ({
        role: a.role,
        value_location: a.value,
        scheme_byte: `0x${a.scheme.toString(16).padStart(2, '0')}`,
        scheme: schemeOf(a.scheme).name,
        value: value(a.value),
        entrypoints: a.entries,
        approval: 'signature Schnorr (SIGHASH_ALL) de cette clé, vérifiée par checkSig dans l’entrée',
      })),
    },
    ...kip20,
  };
}

/**
 * Version du contrat d'une sauvegarde, déduite de son source : il doit être EXACTEMENT celui d'une des versions
 * connues de l'app (1 : sans Covenant ID, 2 : avec). Un champ `contractVersion` éventuel doit concorder.
 */
export function sourceVersion(sources, backup) {
  const src = String(backup?.source ?? '').replace(/\r\n/g, '\n');
  const found = Object.entries(sources).find(([, s]) => s === src);
  if (!found) throw new SendError('Le contrat de cette sauvegarde diffère de ceux de cette version de l’app. Import refusé.');
  const version = Number(found[0]);
  if (backup.contractVersion !== undefined && Number(backup.contractVersion) !== version) {
    throw new SendError('Version de contrat incohérente dans cette sauvegarde. Import refusé.');
  }
  return version;
}

/**
 * Contrôle, à l'import d'une sauvegarde, l'ABI qu'elle contient (si présente) : il doit être identique à celui
 * recalculé localement. Une sauvegarde plus ancienne, sans ABI, reste acceptée (le contrôle d'adresse suffit).
 */
export function checkImportedAbi(abi, expected) {
  if (abi === undefined) return;
  const pick = (x) => JSON.stringify({
    contract: x?.contract,
    template: x?.kcc1?.template_hash,
    tags: x?.kcc1?.entrypoints?.map((e) => `${e.signature}=${e.dispatch_tag}`),
    spks: x?.kcc1?.instances?.map((i) => i.script_public_key?.script),
    auth: x?.kcc2?.authorities?.map((a) => `${a.role}:${a.scheme_byte}:${a.value}`),
  });
  if (pick(abi) !== pick(expected)) throw new Error('L’ABI KCC-1 / KCC-2 de cette sauvegarde ne correspond pas au contrat recompilé. Import refusé.');
}
