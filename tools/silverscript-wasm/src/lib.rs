//! Enveloppe WASM du compilateur Silverscript officiel (kaspanet/silverscript).
//! Aucune logique de compilation ici : on appelle uniquement les fonctions publiques
//! du compilateur et du codec ABI officiels.

use kaspa_txscript::script_builder::ScriptBuilder;
use silverscript_abi::{ArtifactValue, SilAbiArtifact, encode_contract_entry_sig_script};
use silverscript_lang::compiler::{CompileOptions, compile_to_sil_abi_artifact_with_options};
use wasm_bindgen::prelude::*;

fn err<E: std::fmt::Display>(e: E) -> JsError {
    JsError::new(&e.to_string())
}

/// Compile un contrat `.sil` avec ses arguments de constructeur (JSON ABI portable,
/// voir docs/CONSTRUCTOR_ARGS.md). Renvoie l'artefact ABI au format JSON.
#[wasm_bindgen(js_name = compileContract)]
pub fn compile_contract(source: &str, constructor_args_json: &str) -> Result<String, JsError> {
    let args: Vec<ArtifactValue> = serde_json::from_str(constructor_args_json).map_err(err)?;
    let artifact = compile_to_sil_abi_artifact_with_options(source, &args, CompileOptions::default()).map_err(err)?;
    artifact.check_consistency().map_err(err)?;
    serde_json::to_string(&artifact).map_err(err)
}

/// Bytecode (redeem script) d'un contrat de l'artefact.
#[wasm_bindgen(js_name = contractBytecode)]
pub fn contract_bytecode(artifact_json: &str, contract_name: &str) -> Result<Vec<u8>, JsError> {
    let artifact: SilAbiArtifact = serde_json::from_str(artifact_json).map_err(err)?;
    let contract = artifact.contract(contract_name).ok_or_else(|| JsError::new("contrat inconnu"))?;
    Ok(contract.compiled.bytecode.clone())
}

/// Script de signature P2SH complet pour appeler une entrée :
/// arguments encodés + tag de dispatch KCC-01 (codec officiel), puis push du redeem script.
#[wasm_bindgen(js_name = p2shEntrySigScript)]
pub fn p2sh_entry_sig_script(artifact_json: &str, contract_name: &str, entry_name: &str, args_json: &str) -> Result<Vec<u8>, JsError> {
    let artifact: SilAbiArtifact = serde_json::from_str(artifact_json).map_err(err)?;
    let args: Vec<ArtifactValue> = serde_json::from_str(args_json).map_err(err)?;
    let mut sig_script = encode_contract_entry_sig_script(&artifact, contract_name, entry_name, &args).map_err(err)?;
    let contract = artifact.contract(contract_name).ok_or_else(|| JsError::new("contrat inconnu"))?;
    let push = ScriptBuilder::new().add_data(&contract.compiled.bytecode).map_err(err)?.drain();
    sig_script.extend_from_slice(&push);
    Ok(sig_script)
}

/// Version du compilateur embarqué.
#[wasm_bindgen(js_name = compilerVersion)]
pub fn compiler_version() -> String {
    "silverscript 1.0.2 @ 7eb04634bfbae5350c1808efc7e34c4efa7f93af".into()
}
