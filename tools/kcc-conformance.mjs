// Contrôle de conformité KCC-1 / KCC-2 de kCovenants.
//
//   node tools/kcc-conformance.mjs
//
// Partie A : vecteurs de conformité officiels (kaspanet/kccs, copiés dans tools/kcc-vectors/, licence CC0)
//            appliqués aux primitives de src/covenants/kcc1.js et src/covenants/kcc2.js.
// Partie B : les cinq contrats de l'app, compilés par le compilateur Silverscript embarqué (vendor/silverscript),
//            vérifiés octet par octet : tags de dispatch, scripts de signature, enveloppe P2SH (comparée au SDK
//            Kaspa officiel), état, template, continuation du vault, déclarations d'autorité KCC-2.
// Sortie non nulle au premier écart.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (p) => import(pathToFileURL(path.join(root, p)).href);
const kcc1 = await imp('src/covenants/kcc1.ts');
const kcc2 = await imp('src/covenants/kcc2.ts');
const { CONTRACT_SPECS } = await imp('src/covenants/specs.js');
const { hexToBytes: hb, bytesToHex: hx } = kcc1;

let pass = 0;
const fail = (msg) => { console.error(`ÉCHEC : ${msg}`); process.exit(1); };
const eq = (got, want, what) => { if (got !== want) fail(`${what}\n  obtenu  ${got}\n  attendu ${want}`); pass++; };
const rejects = (fn, what) => { try { fn(); } catch { pass++; return; } fail(`${what} : aurait dû être rejeté`); };
const bytesOf = (v) => (v.hex !== undefined ? hb(v.hex) : new Uint8Array(v.count).fill(parseInt(v.repeat_hex, 16)));

// --- Partie A : vecteurs officiels ----------------------------------------------------------------

const V1 = JSON.parse(fs.readFileSync(path.join(root, 'tools/kcc-vectors/kcc-0001-conformance.json'), 'utf8'));
const V2 = JSON.parse(fs.readFileSync(path.join(root, 'tools/kcc-vectors/kcc-0002-authority-schemes.json'), 'utf8'));

for (const v of V1.hash_function) {
  eq(hx(kcc1.blake3(hb(v.input_hex), v.key_hex !== undefined ? hb(v.key_hex) : undefined)), v.hash_hex, `BLAKE3 ${v.id}`);
}
// BLAKE3 au-delà d'un chunk de 1024 octets (arbre) : contrôlé en partie B contre le hash de template calculé
// par le compilateur Rust (crate blake3) pour les contrats dont le template dépasse 1024 octets.

for (const v of V1.data_pushes) {
  const p = bytesOf(v.payload);
  const enc = (e) => (e.hex !== undefined ? e.hex : e.encoded_prefix_hex + hx(p));
  eq(hx(kcc1.pushMinimal(p)), enc(v.push_minimal), `PushMinimal ${v.id}`);
  eq(hx(kcc1.pushExplicit(p)), enc(v.push_explicit), `PushExplicit ${v.id}`);
}

for (const v of V1.scalar_encodings) {
  const value = v.value_decimal !== undefined ? BigInt(v.value_decimal) : v.value_hex !== undefined ? v.value_hex : v.value;
  const val = v.type === 'byte' ? parseInt(value, 16) : value;
  eq(hx(kcc1.statePayload(v.type, val)), v.state_payload_hex, `charge utile d'état ${v.type} ${v.value ?? v.value_decimal ?? v.value_hex}`);
}

{
  const d = V1.dispatch_and_arguments;
  const sig = kcc1.functionSignature(d.entrypoint_name, d.argument_types.map((type) => ({ type })));
  eq(hx(new TextEncoder().encode(sig)), d.function_signature_utf8_hex, 'FunctionSignature step');
  eq(kcc1.dispatchTag(sig), d.dispatch_tag_hex, 'tag de dispatch step');
  const z = V1.zero_argument_dispatch;
  eq(kcc1.dispatchTag(`${z.entrypoint_name}()`), z.dispatch_tag_hex, 'tag de dispatch sans argument');
  for (const r of V1.record_dispatch) {
    if (!r.dispatch_type_names) continue;
    eq(kcc1.dispatchTag(`${r.entrypoint_name}(${r.dispatch_type_names.join(',')})`), r.dispatch_tag_hex, `tag de dispatch ${r.id}`);
  }
}

{
  const p = V1.p2sh_envelope;
  eq(hx(kcc1.blake2b256(hb(p.redeem_script_hex))), p.blake2b_256_hex, 'BLAKE2b-256 de R');
  eq(hx(kcc1.p2shScript(hb(p.redeem_script_hex))), p.script_public_key.script_hex, 'enveloppe P2SH');
  // Script de signature du vecteur : arguments + OP_DATA_4 tag + PushMinimal(R).
  const program = { programHex: p.redeem_script_hex, entries: [{ name: 'step', tag: V1.dispatch_and_arguments.dispatch_tag_hex }] };
  kcc1.verifySigScript(p.signature_script_hex, program, 'step', 4); pass++;
}

{
  const s = V1.state_encoding;
  const fields = s.fields.map((f) => ({ type: f.type, value: f.value_hex ?? (f.type === 'int' ? BigInt(f.value) : f.value) }));
  eq(hx(kcc1.encodeState(fields)), s.encoded_hex, 'EncodeState');
  const back = kcc1.decodeState(hb(s.encoded_hex), s.fields.map((f) => f.type));
  eq(String(back[2]), '-5', 'DecodeState int');
}

for (const t of V1.template_hashes) eq(hx(kcc1.templateHash(hb(t.prefix_hex), hb(t.suffix_hex))), t.hash_hex, `TemplateHash ${t.prefix_hex}/${t.suffix_hex}`);
for (const v of V1.template_views.views) {
  const R = hb(V1.template_views.program_hex);
  const { prefix, suffix } = kcc1.splitProgram(R, { offset: v.start, len: v.len });
  eq(hx(kcc1.templateHash(prefix, suffix)), v.template_hash_hex, `vue de template ${v.fields.join(',')}`);
}
{
  const c = V1.continuation_program;
  const R = kcc1.continuationProgram(hb(c.prefix_hex), [{ type: 'bool', value: c.next_state.b }], hb(c.suffix_hex));
  eq(hx(R), c.redeem_script_hex, 'programme de continuation');
  eq(hx(kcc1.p2shScript(R)), c.script_public_key.script_hex, 'P2SH de la continuation');
}
{
  const ve = V1.hash_committed_virtual_element;
  eq(hx(kcc1.blake3(hb(ve.packed_hex))), ve.commitment_hex, 'élément virtuel (engagement)');
}

for (const r of V1.rejection_vectors) {
  if (r.operation === 'encode_scalar') rejects(() => kcc1.statePayload(r.type, BigInt(r.value_decimal)), r.id);
  else if (r.operation === 'decode_state') rejects(() => kcc1.decodeState(hb(r.encoded_hex), r.fields.map((f) => f.type)), r.id);
  else if (r.operation === 'validate_entrypoints') {
    // Deux entrées au même tag (préimages identiques ou collision tronquée) : programme refusé.
    for (const s of r.function_signatures) eq(kcc1.dispatchTag(s), r.dispatch_tag_hex, `${r.id} : tag ${s}`);
    rejects(() => kcc1.assertDistinctTags(r.function_signatures.map((s) => kcc1.dispatchTag(s))), r.id);
  }
}

// KCC-2 : valeurs d'autorité.
for (const c of V2.constructions) {
  const scheme = parseInt(c.scheme_byte, 16);
  eq(kcc2.schemeOf(scheme).name, c.scheme, `schéma KCC-2 0x${c.scheme_byte}`);
  const material = c.public_key ?? c.redeem_script ?? c.covenant_id;
  eq(kcc2.authorityValue(scheme, material), c.authority_value, `valeur d'autorité ${c.id}`);
  eq(hx(kcc1.pushMinimal(hb(c.authority_value))), c.argument_encoding, `encodage argument ${c.id}`);
  eq(hx(kcc1.pushExplicit(hb(c.authority_value))), c.state_encoding, `encodage état ${c.id}`);
}
for (const b of [0x05, 0x42, 0x7f]) rejects(() => kcc2.schemeOf(b), `octet KCC-2 réservé 0x${b.toString(16)}`);
rejects(() => kcc2.checkAuthorityValue(0x00, '11'.repeat(31)), 'valeur p2pk de 31 octets');

console.log(`Partie A : ${pass} contrôles sur les vecteurs officiels KCC-1 / KCC-2 — OK`);

// --- Partie B : contrats de l'app -----------------------------------------------------------------

const passA = pass;
const silver = await import(pathToFileURL(path.join(root, 'vendor/silverscript/silverscript.js')).href);
await silver.default({ module_or_path: fs.readFileSync(path.join(root, 'vendor/silverscript/silverscript_bg.wasm')) });
const kaspa = await import(pathToFileURL(path.join(root, 'vendor/kaspa/kaspa.js')).href);
await kaspa.default({ module_or_path: fs.readFileSync(path.join(root, 'vendor/kaspa/kaspa_bg.wasm')) });

const k1 = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const k2 = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const spkA = '0000' + '20' + k2 + 'ac';
const spkB = '0000' + 'aa20' + 'ce57216285125006ec18197bd8184221cefa559bb0798410d99a5bba5b07cd1d' + '87';
const bytes = (h) => ({ kind: 'bytes', value: Array.from(hb(h)) });
const samples = {
  TimeLock: [[bytes(k1), { kind: 'int', value: 1_900_000_000_000 }]],
  RecoveryVault: [false, true].map((u) => [bytes(k1), bytes(k2), { kind: 'int', value: 36_000 }, { kind: 'int', value: 1_000_000 }, { kind: 'bool', value: u }]),
  SpendingLimit: [[bytes(k1), bytes(k2), { kind: 'int', value: 100_000_000 }, { kind: 'int', value: 864_000 }]],
  Whitelist: [[bytes(k1), bytes(k2), bytes(spkA), bytes(spkB), bytes(spkA), { kind: 'int', value: 5_000_000 }]],
  DeadManSwitch: [[bytes(k1), bytes(k2), { kind: 'int', value: 2_592_000 }]],
};

const report = [];
const tagsByVersion = {};
for (const spec of Object.values(CONTRACT_SPECS)) {
  // Chaque version (1 : d'origine, 2 : Covenant ID KIP-20) a la même ABI : mêmes entrées, tags et layout d'état.
  eq(Object.keys(spec.lineage).sort().join(','), Object.keys(spec.entries).sort().join(','), `${spec.contract} : lignée déclarée pour chaque entrée`);
  eq(Object.keys(spec.budget).sort().join(','), Object.keys(spec.entries).sort().join(','), `${spec.contract} : budget déclaré pour chaque entrée`);
  for (const [version, file] of Object.entries(spec.files)) {
  const source = fs.readFileSync(path.join(root, 'src/covenants', file), 'utf8').replace(/\r\n/g, '\n');
  const programs = [];
  for (const args of samples[spec.contract]) {
    const artifact = silver.compileContract(source, JSON.stringify(args));
    const program = kcc1.verifyProgram(artifact, spec.contract, { state: spec.state }); pass++;
    // Les entrées déclarées dans la spec de l'app correspondent exactement au programme compilé.
    eq(program.entries.map((e) => e.signature).sort().join(' '), Object.keys(spec.entries).map((n) => `${n}(sig)`).sort().join(' '), `${spec.contract} : entrées`);
    // Enveloppe P2SH : notre calcul == SDK Kaspa officiel.
    const sdk = kaspa.payToScriptHashScript(program.program);
    eq(Number(sdk.version), 0, `${spec.contract} : version du script public P2SH`);
    eq(String(sdk.script).toLowerCase(), program.p2sh.script, `${spec.contract} : enveloppe P2SH (SDK)`);
    // Script de signature de chaque entrée, produit par le codec officiel, contrôlé selon KCC-1 §3.6.
    for (const e of program.entries) {
      const sigScript = silver.p2shEntrySigScript(artifact, spec.contract, e.name, JSON.stringify([{ kind: 'bytes', value: new Array(65).fill(7) }]));
      kcc1.verifySigScript(Uint8Array.from(sigScript), program, e.name, 1); pass++;
    }
    // Autorités KCC-2 déclarées : chaque rôle utilise un schéma standard et sa valeur est bien dans le programme.
    for (const a of spec.authorities) {
      eq(kcc2.schemeOf(a.scheme).name, 'p2pk-schnorr/v1', `${spec.contract} : schéma du rôle ${a.role}`);
      const value = { owner: k1, recovery: k2, heir: k2 }[a.role];
      if (!program.programHex.includes('20' + value)) fail(`${spec.contract} : la clé du rôle ${a.role} n'est pas dans le programme`);
      pass++;
    }
    programs.push(program);
  }
  if (spec.contract === 'RecoveryVault') {
    const [vaulted, unvaulting] = programs;
    eq(vaulted.template.hash, unvaulting.template.hash, 'vault : même template pour les deux états');
    eq(String(vaulted.state.values[0]), 'false', 'vault : état décodé (au coffre)');
    eq(String(unvaulting.state.values[0]), 'true', 'vault : état décodé (retrait en cours)');
    const next = kcc1.continuationProgram(vaulted.template.prefix, [{ type: 'bool', value: true }], vaulted.template.suffix);
    eq(hx(next), unvaulting.programHex, 'vault : continuation KCC-1 de « unvault »');
  }
  const p = programs[0];
  const abiKey = p.entries.map((e) => `${e.signature}=${e.tag}`).sort().join(' ') + ` | ${p.state.span.start}+${p.state.span.len}`;
  if (tagsByVersion[spec.contract] === undefined) tagsByVersion[spec.contract] = abiKey;
  eq(abiKey, tagsByVersion[spec.contract], `${spec.contract} v${version} : même ABI que la version 1`);
  report.push(`  ${(`${spec.contract} v${version}`).padEnd(17)} état ${String(p.state.span.start).padStart(2)}+${p.state.span.len}  template ${p.template.hash.slice(0, 16)}…  ${p.entries.map((e) => `${e.signature}=${e.tag}`).join('  ')}`);
  }
}
// BLAKE3 multi-chunk (arbre) : un programme de plus de 3 ko (destinations de 400 octets, sans usage réel) dont le
// hash de template, calculé par le compilateur Rust (crate blake3), doit être retrouvé par notre implémentation JS.
{
  const spec = CONTRACT_SPECS.whitelist;
  const source = fs.readFileSync(path.join(root, 'src/covenants', spec.file), 'utf8').replace(/\r\n/g, '\n');
  const big = (b) => ({ kind: 'bytes', value: new Array(400).fill(b) });
  const artifact = silver.compileContract(source, JSON.stringify([bytes(k1), bytes(k2), big(1), big(2), big(3), { kind: 'int', value: 1 }]));
  const program = kcc1.verifyProgram(artifact, spec.contract, { state: spec.state });
  if (program.program.length < 2049) fail('programme de test trop court pour l’arbre BLAKE3');
  pass++;
}

console.log(`Partie B : ${pass - passA} contrôles sur les contrats compilés — OK`);
console.log(report.join('\n'));
