//! Validator authorization verification and durable replay protection.
//!
//! Platform-independent authorization enforcement shared by the Windows signer
//! binary (`main.rs`) and `cargo test --lib`.
//!
//! Threat model: a compromised host may reuse a single validator-signed
//! authorization payload (`authorizationPayload`, `authorization.signature`)
//! within its validity window, mutate unsigned wrapper fields to change
//! `authorizationDigest`, or reuse `(contractId, authorizationId)` across
//! re-signed payloads. To close all three paths:
//!
//! 1. Process envelopes, signing requests, authorization wrappers, signed
//!    payloads, and adaptor points are checked against exact key sets and
//!    canonical base64 encodings.
//! 2. Durable replay consumption in `consumed-authorizations/` binds three
//!    independent markers:
//!    - `payload-{sha256(payload_bytes)}.used` (signed payload bytes),
//!    - `id-{sha256("{contractId}:{authorizationId}")}.used` (contract + auth id),
//!    - `{authorization_digest}.used` (canonical authorization wrapper digest).

use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::{Result, canonical_json, signing_target::verify_signing_target};

pub const PROCESS_REQUEST_KIND: &str = "utxoref_dlc_native_signer_process_request_v2";
pub const SIGN_REQUEST_KIND: &str = "utxoref_dlc_native_adaptor_sign_request_v2";
pub const AUTHORIZATION_KIND: &str = "utxoref_dlc_adaptor_sign_authorization_v4";
pub const MAX_AUTHORIZATION_TTL_SECONDS: u64 = 300;
pub const MAX_AUTHORIZATION_CLOCK_SKEW_SECONDS: u64 = 30;
pub const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

const ENVELOPE_KEYS: [&str; 4] = ["challenge", "kind", "request", "requestDigest"];
const REQUEST_KEYS: [&str; 21] = [
    "adaptorPoint",
    "authorization",
    "authorizationDigest",
    "authorizationPayload",
    "cetSetDigest",
    "cetTxid",
    "contractDigest",
    "contractId",
    "fundingTemplateDigest",
    "kind",
    "network",
    "oracleAnnouncementsDigest",
    "oracleEventId",
    "revision",
    "sighash",
    "signerPubkeyX",
    "signingContext",
    "stage",
    "stateRecordHash",
    "transcriptHash",
    "validatorPublicKeySpki",
];
const AUTHORIZATION_KEYS: [&str; 12] = [
    "adaptorPoint",
    "authorizationId",
    "cetTxid",
    "expiresAtUnixSeconds",
    "issuedAtUnixSeconds",
    "kind",
    "oracleAnnouncementsDigest",
    "sighash",
    "signature",
    "signerPubkeyX",
    "stateRecordHash",
    "validatorKeyId",
];
const PAYLOAD_KEYS: [&str; 19] = [
    "adaptorPoint",
    "authorizationId",
    "cetSetDigest",
    "cetTxid",
    "contractDigest",
    "contractId",
    "expiresAtUnixSeconds",
    "fundingTemplateDigest",
    "issuedAtUnixSeconds",
    "kind",
    "network",
    "oracleAnnouncementsDigest",
    "oracleEventId",
    "revision",
    "sighash",
    "signerPubkeyX",
    "stage",
    "stateRecordHash",
    "transcriptHash",
];
const POINT_KEYS: [&str; 2] = ["x", "y"];

#[derive(Debug, Clone)]
pub struct NativeValidatorPolicy {
    pub network: String,
    pub validator_key_ids: Vec<String>,
    pub signer_pubkeys: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct VerifiedRequest {
    pub signer_pubkey: String,
    pub message: [u8; 32],
    pub adaptor_x: String,
    pub adaptor_y: String,
    pub authorization_digest: String,
    pub payload_digest: String,
    pub contract_auth_digest: String,
    pub issued_at: u64,
    pub expires_at: u64,
}

#[derive(Debug, Clone)]
pub struct VerifiedEnvelope {
    pub challenge: String,
    pub request_digest: String,
    pub request: Value,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn decode_hex_32(value: &str, name: &str) -> Result<[u8; 32]> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(format!("{name} must be lowercase 32-byte hex"));
    }
    let decoded = hex::decode(value).map_err(|error| error.to_string())?;
    decoded
        .try_into()
        .map_err(|_| format!("{name} must contain 32 bytes"))
}

fn object<'a>(value: &'a Value, name: &str) -> Result<&'a Map<String, Value>> {
    value
        .as_object()
        .ok_or_else(|| format!("{name} must be an object"))
}

fn string<'a>(object: &'a Map<String, Value>, name: &str) -> Result<&'a str> {
    object
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{name} must be a string"))
}

fn safe_u64(object: &Map<String, Value>, name: &str) -> Result<u64> {
    let value = object
        .get(name)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("{name} must be a non-negative integer"))?;
    if value > 9_007_199_254_740_991 {
        return Err(format!("{name} exceeds the safe integer range"));
    }
    Ok(value)
}

fn require_exact_keys(map: &Map<String, Value>, expected: &[&str], label: &str) -> Result<()> {
    if map.len() != expected.len() || expected.iter().any(|key| !map.contains_key(*key)) {
        return Err(format!("{label} schema contains unexpected or missing fields"));
    }
    Ok(())
}

fn decode_canonical_base64(value: &str, label: &str) -> Result<Vec<u8>> {
    let decoded = BASE64
        .decode(value)
        .map_err(|error| format!("{label} is not valid base64: {error}"))?;
    if BASE64.encode(&decoded) != value {
        return Err(format!("{label} must be canonical base64"));
    }
    Ok(decoded)
}

fn validate_identifier(value: &str, allow_colon: bool, label: &str) -> Result<()> {
    if value.is_empty() || value.len() > 128 {
        return Err(format!("{label} must contain 1..128 safe identifier characters"));
    }
    let valid = value.bytes().all(|byte| {
        byte.is_ascii_alphanumeric()
            || matches!(byte, b'.' | b'_' | b'-')
            || (allow_colon && byte == b':')
    });
    if !valid {
        return Err(format!("{label} contains disallowed characters"));
    }
    Ok(())
}

pub fn ed25519_public_from_spki(value: &str) -> Result<(VerifyingKey, String)> {
    let decoded = decode_canonical_base64(value, "validatorPublicKeySpki")?;
    if decoded.len() != 44 || decoded[..12] != ED25519_SPKI_PREFIX {
        return Err("validator public key is not canonical Ed25519 SPKI".to_owned());
    }
    let key: [u8; 32] = decoded[12..]
        .try_into()
        .map_err(|_| "validator Ed25519 key is malformed".to_owned())?;
    let verifying_key = VerifyingKey::from_bytes(&key).map_err(|error| error.to_string())?;
    Ok((verifying_key, sha256_hex(&decoded)))
}

fn sorted_hex_array(
    policy_object: &Map<String, Value>,
    name: &str,
    maximum: usize,
) -> Result<Vec<String>> {
    let values = policy_object
        .get(name)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("validator policy {name} must be an array"))?;
    if values.is_empty() || values.len() > maximum {
        return Err(format!(
            "validator policy {name} must contain between 1 and {maximum} entries"
        ));
    }
    let mut normalized = Vec::with_capacity(values.len());
    for value in values {
        let entry = value
            .as_str()
            .ok_or_else(|| format!("validator policy {name} entries must be strings"))?;
        decode_hex_32(entry, &format!("validator policy {name} entry"))?;
        normalized.push(entry.to_owned());
    }
    if normalized.windows(2).any(|pair| pair[0] >= pair[1]) {
        return Err(format!(
            "validator policy {name} entries must be sorted and unique"
        ));
    }
    Ok(normalized)
}

pub fn load_validator_policy(path: &Path, expected_digest: &str) -> Result<NativeValidatorPolicy> {
    decode_hex_32(expected_digest, "validator policy digest")?;
    let metadata =
        fs::symlink_metadata(path).map_err(|error| format!("validator policy: {error}"))?;
    if !path.is_absolute()
        || !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > 65_536
    {
        return Err(
            "validator policy must be a bounded absolute regular non-symlink file".to_owned(),
        );
    }
    let bytes = fs::read(path).map_err(|error| format!("validator policy: {error}"))?;
    if sha256_hex(&bytes) != expected_digest {
        return Err("validator policy digest differs from the audited launch argument".to_owned());
    }
    let policy: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    if canonical_json(&policy)?.as_bytes() != bytes {
        return Err("validator policy is not canonical JSON".to_owned());
    }
    let policy_object = object(&policy, "validator policy")?;
    if policy_object.len() != 4
        || string(policy_object, "kind")? != "utxoref_dlc_native_validator_policy_v1"
    {
        return Err("validator policy schema is invalid".to_owned());
    }
    let network = string(policy_object, "network")?.to_owned();
    if network != "bitcoin-testnet4" {
        return Err("native signer policy permits only bitcoin-testnet4".to_owned());
    }
    Ok(NativeValidatorPolicy {
        network,
        validator_key_ids: sorted_hex_array(policy_object, "validatorKeyIds", 16)?,
        signer_pubkeys: sorted_hex_array(policy_object, "signerPubkeyXs", 64)?,
    })
}

fn authorization_window(
    payload: &Map<String, Value>,
    authorization: &Map<String, Value>,
) -> Result<(u64, u64)> {
    let issued_at = safe_u64(payload, "issuedAtUnixSeconds")?;
    let expires_at = safe_u64(payload, "expiresAtUnixSeconds")?;
    if issued_at != safe_u64(authorization, "issuedAtUnixSeconds")?
        || expires_at != safe_u64(authorization, "expiresAtUnixSeconds")?
    {
        return Err("authorization lifetime differs from its signed payload".to_owned());
    }
    if expires_at <= issued_at || expires_at - issued_at > MAX_AUTHORIZATION_TTL_SECONDS {
        return Err(format!(
            "signing authorization lifetime must be 1..{MAX_AUTHORIZATION_TTL_SECONDS} seconds"
        ));
    }
    Ok((issued_at, expires_at))
}

pub fn current_unix_seconds() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "system clock is before the UNIX epoch".to_owned())?
        .as_secs())
}

pub fn verify_authorization_freshness(issued_at: u64, expires_at: u64, now: u64) -> Result<()> {
    if issued_at > now.saturating_add(MAX_AUTHORIZATION_CLOCK_SKEW_SECONDS) {
        return Err("signing authorization is not yet valid".to_owned());
    }
    if expires_at < now {
        return Err("signing authorization has expired".to_owned());
    }
    Ok(())
}

pub fn verify_process_envelope(input: &[u8]) -> Result<VerifiedEnvelope> {
    let envelope: Value = serde_json::from_slice(input).map_err(|error| error.to_string())?;
    let envelope_object = object(&envelope, "process envelope")?;
    require_exact_keys(envelope_object, &ENVELOPE_KEYS, "process envelope")?;
    if string(envelope_object, "kind")? != PROCESS_REQUEST_KIND {
        return Err("wrong process request kind".to_owned());
    }
    let challenge = string(envelope_object, "challenge")?.to_owned();
    decode_hex_32(&challenge, "challenge")?;
    let request = envelope_object
        .get("request")
        .ok_or_else(|| "request is required".to_owned())?
        .clone();
    let request_json = canonical_json(&request)?;
    let request_digest = sha256_hex(request_json.as_bytes());
    if request_digest != string(envelope_object, "requestDigest")? {
        return Err("process request digest mismatch".to_owned());
    }
    Ok(VerifiedEnvelope {
        challenge,
        request_digest,
        request,
    })
}

pub fn verify_request(request: &Value, policy: &NativeValidatorPolicy) -> Result<VerifiedRequest> {
    verify_request_at(request, policy, current_unix_seconds()?)
}

pub fn verify_request_at(
    request: &Value,
    policy: &NativeValidatorPolicy,
    now: u64,
) -> Result<VerifiedRequest> {
    let request_object = object(request, "request")?;
    if request_object.contains_key("secret") || request_object.contains_key("keyHandle") {
        return Err("host-supplied secrets and key handles are forbidden".to_owned());
    }
    require_exact_keys(request_object, &REQUEST_KEYS, "native signing request")?;
    if string(request_object, "kind")? != SIGN_REQUEST_KIND {
        return Err("wrong native adaptor signing request kind".to_owned());
    }
    let authorization = request_object
        .get("authorization")
        .ok_or_else(|| "authorization is required".to_owned())?;
    let authorization_object = object(authorization, "authorization")?;
    require_exact_keys(authorization_object, &AUTHORIZATION_KEYS, "authorization")?;
    if string(authorization_object, "kind")? != AUTHORIZATION_KIND {
        return Err("wrong adaptor signing authorization kind".to_owned());
    }
    let payload_bytes = decode_canonical_base64(
        string(request_object, "authorizationPayload")?,
        "authorizationPayload",
    )?;
    let payload: Value =
        serde_json::from_slice(&payload_bytes).map_err(|error| error.to_string())?;
    if canonical_json(&payload)?.as_bytes() != payload_bytes {
        return Err("authorization payload is not canonical JSON".to_owned());
    }
    let payload_object = object(&payload, "authorization payload")?;
    require_exact_keys(payload_object, &PAYLOAD_KEYS, "authorization payload")?;
    if string(payload_object, "kind")? != AUTHORIZATION_KIND {
        return Err("wrong signed authorization kind".to_owned());
    }
    if string(payload_object, "network")? != policy.network {
        return Err(
            "authorization network is not permitted by the audited signer policy".to_owned(),
        );
    }
    let contract_id = string(payload_object, "contractId")?;
    let authorization_id = string(payload_object, "authorizationId")?;
    validate_identifier(contract_id, false, "contractId")?;
    validate_identifier(authorization_id, true, "authorizationId")?;
    if policy
        .signer_pubkeys
        .binary_search(&string(payload_object, "signerPubkeyX")?.to_owned())
        .is_err()
    {
        return Err("signer public key is not pinned by the audited signer policy".to_owned());
    }
    for name in [
        "contractId",
        "contractDigest",
        "stateRecordHash",
        "transcriptHash",
        "cetSetDigest",
        "network",
        "stage",
        "signerPubkeyX",
        "cetTxid",
        "fundingTemplateDigest",
        "oracleAnnouncementsDigest",
        "oracleEventId",
        "sighash",
    ] {
        if string(payload_object, name)? != string(request_object, name)? {
            return Err(format!("signed {name} differs from native request"));
        }
    }
    if safe_u64(payload_object, "revision")? != safe_u64(request_object, "revision")? {
        return Err("signed revision differs from native request".to_owned());
    }
    if authorization_id != string(authorization_object, "authorizationId")?
        || string(payload_object, "stateRecordHash")?
            != string(authorization_object, "stateRecordHash")?
        || string(payload_object, "signerPubkeyX")?
            != string(authorization_object, "signerPubkeyX")?
        || string(payload_object, "sighash")? != string(authorization_object, "sighash")?
    {
        return Err("authorization object differs from its signed payload".to_owned());
    }
    let payload_point = object(
        payload_object
            .get("adaptorPoint")
            .ok_or_else(|| "signed adaptorPoint is required".to_owned())?,
        "signed adaptorPoint",
    )?;
    let request_point = object(
        request_object
            .get("adaptorPoint")
            .ok_or_else(|| "request adaptorPoint is required".to_owned())?,
        "request adaptorPoint",
    )?;
    let authorization_point = object(
        authorization_object
            .get("adaptorPoint")
            .ok_or_else(|| "authorization adaptorPoint is required".to_owned())?,
        "authorization adaptorPoint",
    )?;
    require_exact_keys(payload_point, &POINT_KEYS, "signed adaptorPoint")?;
    require_exact_keys(request_point, &POINT_KEYS, "request adaptorPoint")?;
    require_exact_keys(authorization_point, &POINT_KEYS, "authorization adaptorPoint")?;
    if string(payload_object, "cetTxid")? != string(authorization_object, "cetTxid")?
        || string(payload_object, "oracleAnnouncementsDigest")?
            != string(authorization_object, "oracleAnnouncementsDigest")?
    {
        return Err("authorization object differs from its signed payload".to_owned());
    }
    for coordinate in ["x", "y"] {
        let expected = string(payload_point, coordinate)?;
        if expected != string(request_point, coordinate)?
            || expected != string(authorization_point, coordinate)?
        {
            return Err(format!(
                "adaptor point {coordinate} differs from signed authorization"
            ));
        }
    }
    let (validator, validator_key_id) =
        ed25519_public_from_spki(string(request_object, "validatorPublicKeySpki")?)?;
    if policy
        .validator_key_ids
        .binary_search(&validator_key_id)
        .is_err()
    {
        return Err("validator identity is not pinned by the audited signer policy".to_owned());
    }
    if string(authorization_object, "validatorKeyId")? != validator_key_id {
        return Err("authorization validator key ID differs from its public key".to_owned());
    }
    let signature_bytes = decode_canonical_base64(
        string(authorization_object, "signature")?,
        "authorization.signature",
    )?;
    let signature = Signature::from_slice(&signature_bytes).map_err(|error| error.to_string())?;
    validator
        .verify(&payload_bytes, &signature)
        .map_err(|_| "validator authorization signature is invalid".to_owned())?;
    let (issued_at, expires_at) = authorization_window(payload_object, authorization_object)?;
    verify_authorization_freshness(issued_at, expires_at, now)?;
    let authorization_digest = sha256_hex(canonical_json(authorization)?.as_bytes());
    if authorization_digest != string(request_object, "authorizationDigest")? {
        return Err("authorization digest mismatch".to_owned());
    }
    let payload_digest = sha256_hex(&payload_bytes);
    let contract_auth_digest = sha256_hex(format!("{contract_id}:{authorization_id}").as_bytes());
    if string(payload_object, "stage")? != "COUNTERPARTY_SIGNATURES_VERIFIED" {
        return Err("authorization stage is not signable".to_owned());
    }
    // MAIN-3: never sign a bare sighash. Re-derive the CET's script-path
    // sighash and the oracle adaptor point from the signing context, and sign
    // only if the validator-signed payload names exactly that target.
    let target = verify_signing_target(request_object, payload_object)?;
    Ok(VerifiedRequest {
        signer_pubkey: string(request_object, "signerPubkeyX")?.to_owned(),
        message: target.sighash,
        adaptor_x: hex::encode(target.adaptor_x),
        adaptor_y: hex::encode(target.adaptor_y),
        authorization_digest,
        payload_digest,
        contract_auth_digest,
        issued_at,
        expires_at,
    })
}

fn replay_marker_names(verified: &VerifiedRequest) -> Result<[String; 3]> {
    decode_hex_32(&verified.payload_digest, "payload digest")?;
    decode_hex_32(&verified.contract_auth_digest, "contract authorization digest")?;
    decode_hex_32(&verified.authorization_digest, "authorization digest")?;
    Ok([
        format!("payload-{}.used", verified.payload_digest),
        format!("id-{}.used", verified.contract_auth_digest),
        format!("{}.used", verified.authorization_digest),
    ])
}

pub fn reject_consumed_authorization(key_directory: &Path, verified: &VerifiedRequest) -> Result<()> {
    let markers = replay_marker_names(verified)?;
    let consumed_directory = key_directory.join("consumed-authorizations");
    match fs::symlink_metadata(&consumed_directory) {
        Ok(metadata) => {
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err(
                    "signer replay store must be a regular non-symlink directory".to_owned(),
                );
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("could not inspect signer replay store: {error}")),
    }
    for marker in markers {
        let marker_path = consumed_directory.join(marker);
        match fs::symlink_metadata(&marker_path) {
            Ok(_) => return Err("signer authorization was already durably consumed".to_owned()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("could not inspect signer replay store: {error}")),
        }
    }
    Ok(())
}

pub fn consume_authorization(key_directory: &Path, verified: &VerifiedRequest) -> Result<()> {
    let markers = replay_marker_names(verified)?;
    let consumed_directory = key_directory.join("consumed-authorizations");
    match fs::create_dir(&consumed_directory) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(format!("could not create signer replay store: {error}")),
    }
    let metadata = fs::symlink_metadata(&consumed_directory)
        .map_err(|error| format!("could not inspect signer replay store: {error}"))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("signer replay store must be a regular non-symlink directory".to_owned());
    }
    for marker_name in markers {
        let marker_path = consumed_directory.join(&marker_name);
        let mut marker = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&marker_path)
            .map_err(|error| {
                if error.kind() == io::ErrorKind::AlreadyExists {
                    "signer authorization was already durably consumed".to_owned()
                } else {
                    format!("could not consume signer authorization: {error}")
                }
            })?;
        marker
            .write_all(format!("{marker_name}\n").as_bytes())
            .map_err(|error| format!("could not persist signer authorization: {error}"))?;
        marker
            .sync_all()
            .map_err(|error| format!("could not fsync signer authorization: {error}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use std::{
        path::PathBuf,
        sync::atomic::{AtomicUsize, Ordering},
    };

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "utxoref-auth-test-{label}-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst)
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            TempDir(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn spki_for(key: &SigningKey) -> (String, String) {
        let mut spki = Vec::with_capacity(44);
        spki.extend_from_slice(&ED25519_SPKI_PREFIX);
        spki.extend_from_slice(key.verifying_key().as_bytes());
        (BASE64.encode(&spki), sha256_hex(&spki))
    }

    fn build_signed_request(
        validator_key: &SigningKey,
        contract_id: &str,
        authorization_id: &str,
        issued_at: u64,
        expires_at: u64,
    ) -> (Value, NativeValidatorPolicy) {
        let vectors: Value = serde_json::from_str(include_str!("../tests/signing_target_vectors.json"))
            .expect("vector JSON");
        let valid = &vectors["valid"];
        let expected = &valid["expected"];
        let signing_context = valid["signingContext"].clone();
        let (spki_b64, validator_key_id) = spki_for(validator_key);
        let signer_pubkey = expected["signerPubkeyX"].as_str().unwrap().to_owned();
        let contract_digest = "11".repeat(32);
        let state_record_hash = "22".repeat(32);
        let transcript_hash = "33".repeat(32);

        let payload = serde_json::json!({
            "kind": AUTHORIZATION_KIND,
            "authorizationId": authorization_id,
            "contractId": contract_id,
            "network": "bitcoin-testnet4",
            "contractDigest": contract_digest,
            "stateRecordHash": state_record_hash,
            "transcriptHash": transcript_hash,
            "revision": 4,
            "stage": "COUNTERPARTY_SIGNATURES_VERIFIED",
            "cetSetDigest": expected["cetSetDigest"],
            "fundingTemplateDigest": expected["fundingTemplateDigest"],
            "oracleAnnouncementsDigest": expected["oracleAnnouncementsDigest"],
            "oracleEventId": expected["oracleEventId"],
            "cetTxid": expected["cetTxid"],
            "signerPubkeyX": signer_pubkey,
            "sighash": expected["sighash"],
            "adaptorPoint": expected["adaptorPoint"],
            "issuedAtUnixSeconds": issued_at,
            "expiresAtUnixSeconds": expires_at
        });
        let payload_bytes = canonical_json(&payload).unwrap().into_bytes();
        let signature = validator_key.sign(&payload_bytes);
        let authorization = serde_json::json!({
            "kind": AUTHORIZATION_KIND,
            "authorizationId": authorization_id,
            "stateRecordHash": state_record_hash,
            "signerPubkeyX": signer_pubkey,
            "cetTxid": expected["cetTxid"],
            "oracleAnnouncementsDigest": expected["oracleAnnouncementsDigest"],
            "sighash": expected["sighash"],
            "adaptorPoint": expected["adaptorPoint"],
            "issuedAtUnixSeconds": issued_at,
            "expiresAtUnixSeconds": expires_at,
            "validatorKeyId": validator_key_id,
            "signature": BASE64.encode(signature.to_bytes())
        });
        let authorization_digest = sha256_hex(canonical_json(&authorization).unwrap().as_bytes());
        let request = serde_json::json!({
            "kind": SIGN_REQUEST_KIND,
            "network": "bitcoin-testnet4",
            "contractId": contract_id,
            "contractDigest": contract_digest,
            "stateRecordHash": state_record_hash,
            "transcriptHash": transcript_hash,
            "revision": 4,
            "stage": "COUNTERPARTY_SIGNATURES_VERIFIED",
            "cetSetDigest": expected["cetSetDigest"],
            "fundingTemplateDigest": expected["fundingTemplateDigest"],
            "oracleAnnouncementsDigest": expected["oracleAnnouncementsDigest"],
            "oracleEventId": expected["oracleEventId"],
            "cetTxid": expected["cetTxid"],
            "authorizationDigest": authorization_digest,
            "authorizationPayload": BASE64.encode(&payload_bytes),
            "authorization": authorization,
            "validatorPublicKeySpki": spki_b64,
            "signerPubkeyX": signer_pubkey,
            "sighash": expected["sighash"],
            "adaptorPoint": expected["adaptorPoint"],
            "signingContext": signing_context
        });
        let policy = NativeValidatorPolicy {
            network: "bitcoin-testnet4".to_owned(),
            validator_key_ids: vec![validator_key_id],
            signer_pubkeys: vec![signer_pubkey],
        };
        (request, policy)
    }

    #[test]
    fn valid_request_verifies_and_consumes_once() {
        let dir = TempDir::new("consume-once");
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let now = 1_800_000_050u64;
        let (request, policy) = build_signed_request(&key, "contract-1", "cet:0:oracle-set:0", now - 10, now + 110);
        let verified = verify_request_at(&request, &policy, now).unwrap();
        reject_consumed_authorization(&dir.0, &verified).unwrap();
        consume_authorization(&dir.0, &verified).unwrap();
        let err = reject_consumed_authorization(&dir.0, &verified).unwrap_err();
        assert!(err.contains("already durably consumed"), "{err}");
        let err = consume_authorization(&dir.0, &verified).unwrap_err();
        assert!(err.contains("already durably consumed"), "{err}");
    }

    #[test]
    fn mutated_authorization_wrapper_is_rejected_before_replay() {
        let key = SigningKey::from_bytes(&[9u8; 32]);
        let now = 1_800_000_050u64;
        let (mut request, policy) = build_signed_request(&key, "contract-2", "cet:0:oracle-set:0", now - 10, now + 110);
        // Simulate a compromised host injecting an unsigned wrapper field and
        // recomputing authorizationDigest to evade digest-only replay checks.
        request["authorization"]
            .as_object_mut()
            .unwrap()
            .insert("replayPad".to_owned(), Value::from(1));
        let mutated_digest = sha256_hex(canonical_json(&request["authorization"]).unwrap().as_bytes());
        request["authorizationDigest"] = Value::String(mutated_digest);
        let err = verify_request_at(&request, &policy, now).unwrap_err();
        assert!(err.contains("authorization schema"), "{err}");

        // Also reject extra keys inside authorization.adaptorPoint.
        let (mut request2, policy2) = build_signed_request(&key, "contract-2b", "cet:0:oracle-set:0", now - 10, now + 110);
        request2["authorization"]["adaptorPoint"]
            .as_object_mut()
            .unwrap()
            .insert("pad".to_owned(), Value::from(2));
        let mutated_digest2 = sha256_hex(canonical_json(&request2["authorization"]).unwrap().as_bytes());
        request2["authorizationDigest"] = Value::String(mutated_digest2);
        let err2 = verify_request_at(&request2, &policy2, now).unwrap_err();
        assert!(err2.contains("authorization adaptorPoint schema"), "{err2}");
    }

    #[test]
    fn replay_store_blocks_same_payload_or_same_contract_authorization_id() {
        let dir = TempDir::new("multi-marker");
        let key1 = SigningKey::from_bytes(&[11u8; 32]);
        let key2 = SigningKey::from_bytes(&[12u8; 32]);
        let now = 1_800_000_050u64;
        let (request1, _) = build_signed_request(&key1, "contract-3", "cet:0:oracle-set:0", now - 10, now + 110);
        let (request2, _) = build_signed_request(&key2, "contract-3", "cet:0:oracle-set:0", now - 5, now + 115);
        let (_, id1) = spki_for(&key1);
        let (_, id2) = spki_for(&key2);
        let mut validator_key_ids = vec![id1, id2];
        validator_key_ids.sort();
        let policy = NativeValidatorPolicy {
            network: "bitcoin-testnet4".to_owned(),
            validator_key_ids,
            signer_pubkeys: vec![request1["signerPubkeyX"].as_str().unwrap().to_owned()],
        };
        let verified1 = verify_request_at(&request1, &policy, now).unwrap();
        let verified2 = verify_request_at(&request2, &policy, now).unwrap();
        assert_ne!(verified1.authorization_digest, verified2.authorization_digest);
        assert_ne!(verified1.payload_digest, verified2.payload_digest);
        assert_eq!(verified1.contract_auth_digest, verified2.contract_auth_digest);

        consume_authorization(&dir.0, &verified1).unwrap();
        // Second authorization with same (contractId, authorizationId) must fail.
        let err = reject_consumed_authorization(&dir.0, &verified2).unwrap_err();
        assert!(err.contains("already durably consumed"), "{err}");

        // Synthetic test: same payload_digest with distinct wrapper/id markers must also fail.
        let mut same_payload = verified1.clone();
        same_payload.authorization_digest = "aa".repeat(32);
        same_payload.contract_auth_digest = "bb".repeat(32);
        let err_payload = reject_consumed_authorization(&dir.0, &same_payload).unwrap_err();
        assert!(err_payload.contains("already durably consumed"), "{err_payload}");
    }

    #[test]
    fn colon_in_contract_id_and_extra_envelope_fields_are_rejected() {
        let key = SigningKey::from_bytes(&[15u8; 32]);
        let now = 1_800_000_050u64;
        let (request, policy) = build_signed_request(&key, "contract:colon", "cet:0", now - 10, now + 110);
        let err = verify_request_at(&request, &policy, now).unwrap_err();
        assert!(err.contains("contractId"), "{err}");

        let (valid_req, _) = build_signed_request(&key, "contract-ok", "cet:0", now - 10, now + 110);
        let req_digest = sha256_hex(canonical_json(&valid_req).unwrap().as_bytes());
        let env = serde_json::json!({
            "kind": PROCESS_REQUEST_KIND,
            "challenge": "ab".repeat(32),
            "requestDigest": req_digest,
            "request": valid_req,
            "extra": true
        });
        let err_env = verify_process_envelope(&serde_json::to_vec(&env).unwrap()).unwrap_err();
        assert!(err_env.contains("process envelope schema"), "{err_env}");
    }
}
