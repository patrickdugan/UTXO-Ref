#![deny(unsafe_op_in_unsafe_fn)]

use std::{
    env,
    ffi::{OsString, c_void},
    fs,
    io::{self, Read, Write},
    mem::size_of,
    ops::Deref,
    os::windows::ffi::OsStringExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    ptr,
};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use ed25519_dalek::{Signer, SigningKey};
use k256::{
    AffinePoint, EncodedPoint, FieldBytes, ProjectivePoint, Scalar,
    elliptic_curve::{
        bigint::U256,
        ff::PrimeField,
        group::Group,
        ops::Reduce,
        sec1::{FromEncodedPoint, ToEncodedPoint},
    },
};
use rand_core::{OsRng, RngCore};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use utxoref_dlc_signer::{
    authorization::{
        ED25519_SPKI_PREFIX, consume_authorization, current_unix_seconds, decode_hex_32,
        load_validator_policy, reject_consumed_authorization, sha256_hex,
        verify_authorization_freshness, verify_process_envelope, verify_request,
    },
    canonical_json,
    clock_store::guard_signer_clock,
};
use zeroize::{Zeroize, Zeroizing};

#[repr(C)]
struct DataBlob {
    length: u32,
    data: *mut u8,
}

#[link(name = "crypt32")]
unsafe extern "system" {
    fn CryptUnprotectData(
        input: *const DataBlob,
        description: *mut *mut u16,
        optional_entropy: *const DataBlob,
        reserved: *const c_void,
        prompt: *const c_void,
        flags: u32,
        output: *mut DataBlob,
    ) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> *mut c_void;
    fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
    fn GetProcessMitigationPolicy(
        process: *mut c_void,
        policy: i32,
        buffer: *mut c_void,
        length: usize,
    ) -> i32;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
    fn SetDefaultDllDirectories(flags: u32) -> i32;
    fn SetProcessMitigationPolicy(policy: i32, buffer: *const c_void, length: usize) -> i32;
    fn VirtualLock(address: *const c_void, size: usize) -> i32;
    fn VirtualUnlock(address: *const c_void, size: usize) -> i32;
}

const CRYPTPROTECT_UI_FORBIDDEN: u32 = 1;
const LOAD_LIBRARY_SEARCH_SYSTEM32: u32 = 0x0000_0800;
const PROCESS_DYNAMIC_CODE_POLICY: i32 = 2;
const PROCESS_EXTENSION_POINT_DISABLE_POLICY: i32 = 6;
const PROCESS_SIGNATURE_POLICY: i32 = 8;
const PROCESS_IMAGE_LOAD_POLICY: i32 = 10;

const PROCESS_RESPONSE_KIND: &str = "utxoref_dlc_native_signer_process_response_v2";
const MAX_EXECUTABLE_BYTES: u64 = 128 * 1024 * 1024;
const PRESIGNATURE_KIND: &str = "tradelayer_dlc_adaptor_presig_v1";

fn apply_process_mitigations() -> Result<()> {
    let policies = [
        (
            "dynamic-code prohibition",
            PROCESS_DYNAMIC_CODE_POLICY,
            0x1u32,
        ),
        (
            "extension-point disablement",
            PROCESS_EXTENSION_POINT_DISABLE_POLICY,
            0x1u32,
        ),
        (
            "Microsoft-signed image restriction",
            PROCESS_SIGNATURE_POLICY,
            0x1u32,
        ),
        (
            "remote and low-integrity image restriction",
            PROCESS_IMAGE_LOAD_POLICY,
            0x7u32,
        ),
    ];
    // SAFETY: each policy buffer is a live u32 matching the documented Flags
    // union layout; the pseudo-handle is valid for the process lifetime.
    unsafe {
        if SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) == 0 {
            return Err(format!(
                "could not restrict DLL search to System32: {}",
                io::Error::last_os_error()
            ));
        }
        let process = GetCurrentProcess();
        for (name, policy, flags) in policies {
            if SetProcessMitigationPolicy(policy, (&flags as *const u32).cast(), size_of::<u32>())
                == 0
            {
                return Err(format!(
                    "could not apply process {name}: {}",
                    io::Error::last_os_error()
                ));
            }
            let mut observed = 0u32;
            if GetProcessMitigationPolicy(
                process,
                policy,
                (&mut observed as *mut u32).cast(),
                size_of::<u32>(),
            ) == 0
                || observed & flags != flags
            {
                return Err(format!("process {name} did not remain enabled"));
            }
        }
    }
    Ok(())
}

type Result<T> = std::result::Result<T, String>;

#[derive(Serialize)]
struct Presignature {
    kind: &'static str,
    rx: String,
    s0: String,
    #[serde(rename = "R0x")]
    r0x: String,
    #[serde(rename = "R0y")]
    r0y: String,
    #[serde(rename = "Tx")]
    tx: String,
    #[serde(rename = "Ty")]
    ty: String,
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn verified_executable_digest(expected_digest: &str) -> Result<String> {
    decode_hex_32(expected_digest, "expected executable digest")?;
    let executable = env::current_exe().map_err(|error| format!("current executable: {error}"))?;
    let metadata = fs::symlink_metadata(&executable)
        .map_err(|error| format!("current executable: {error}"))?;
    if !executable.is_absolute()
        || !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() == 0
        || metadata.len() > MAX_EXECUTABLE_BYTES
    {
        return Err(
            "current executable must be a bounded absolute regular non-symlink file".to_owned(),
        );
    }
    let bytes = fs::read(&executable).map_err(|error| format!("current executable: {error}"))?;
    let observed = sha256_hex(&bytes);
    if observed != expected_digest {
        return Err(
            "current executable digest differs from the audited launch argument".to_owned(),
        );
    }
    Ok(observed)
}

fn tagged_hash(tag: &str, parts: &[&[u8]]) -> [u8; 32] {
    let tag_hash = sha256(tag.as_bytes());
    let mut digest = Sha256::new();
    digest.update(tag_hash);
    digest.update(tag_hash);
    for part in parts {
        digest.update(part);
    }
    digest.finalize().into()
}

fn scalar_from_bytes(bytes: &[u8; 32], name: &str) -> Result<Scalar> {
    let mut representation = FieldBytes::from(*bytes);
    let candidate = Scalar::from_repr(representation);
    representation.zeroize();
    let scalar = Option::<Scalar>::from(candidate)
        .ok_or_else(|| format!("{name} is outside the secp256k1 scalar field"))?;
    if bool::from(scalar.is_zero()) {
        return Err(format!("{name} must be nonzero"));
    }
    Ok(scalar)
}

fn reduce_scalar(bytes: [u8; 32]) -> Scalar {
    <Scalar as Reduce<U256>>::reduce_bytes(&FieldBytes::from(bytes))
}

fn affine_coordinates(point: ProjectivePoint, name: &str) -> Result<([u8; 32], [u8; 32])> {
    if bool::from(point.is_identity()) {
        return Err(format!("{name} is the point at infinity"));
    }
    let encoded = AffinePoint::from(point).to_encoded_point(false);
    let x_bytes = encoded
        .x()
        .ok_or_else(|| format!("{name} has no x coordinate"))?;
    let x: [u8; 32] = x_bytes[..]
        .try_into()
        .map_err(|_| format!("{name} x coordinate is malformed"))?;
    let y_bytes = encoded
        .y()
        .ok_or_else(|| format!("{name} has no y coordinate"))?;
    let y: [u8; 32] = y_bytes[..]
        .try_into()
        .map_err(|_| format!("{name} y coordinate is malformed"))?;
    Ok((x, y))
}

fn parse_point(x: &str, y: &str) -> Result<ProjectivePoint> {
    let x = decode_hex_32(x, "adaptorPoint.x")?;
    let y = decode_hex_32(y, "adaptorPoint.y")?;
    let mut encoded = [0u8; 65];
    encoded[0] = 4;
    encoded[1..33].copy_from_slice(&x);
    encoded[33..].copy_from_slice(&y);
    let encoded = EncodedPoint::from_bytes(encoded).map_err(|error| error.to_string())?;
    let point = Option::<AffinePoint>::from(AffinePoint::from_encoded_point(&encoded))
        .ok_or_else(|| "adaptor point is not on secp256k1".to_owned())?;
    Ok(ProjectivePoint::from(point))
}

fn challenge(rx: &[u8; 32], px: &[u8; 32], message: &[u8; 32]) -> Scalar {
    reduce_scalar(tagged_hash("BIP0340/challenge", &[rx, px, message]))
}

fn adaptor_sign(
    secret_bytes: &[u8; 32],
    message: [u8; 32],
    adaptor_x: &str,
    adaptor_y: &str,
) -> Result<Presignature> {
    let mut secret = Zeroizing::new(scalar_from_bytes(secret_bytes, "signer secret")?);
    let public_point = ProjectivePoint::GENERATOR * *secret;
    let (public_x, public_y) = affine_coordinates(public_point, "signer public key")?;
    if public_y[31] & 1 == 1 {
        *secret = -*secret;
    }
    let mut auxiliary = Zeroizing::new([0u8; 32]);
    OsRng.fill_bytes(&mut auxiliary[..]);
    let aux_hash = Zeroizing::new(tagged_hash("BIP0340/aux", &[&auxiliary[..]]));
    let mut tbase = Zeroizing::new(secret.to_bytes());
    for (left, right) in tbase.iter_mut().zip(aux_hash.iter().copied()) {
        *left ^= right;
    }
    let adaptor_point = parse_point(adaptor_x, adaptor_y)?;
    let (tx, ty) = affine_coordinates(adaptor_point, "adaptor point")?;
    let compressed_prefix = if ty[31] & 1 == 0 { 0x02 } else { 0x03 };
    let mut compressed_adaptor = [0u8; 33];
    compressed_adaptor[0] = compressed_prefix;
    compressed_adaptor[1..].copy_from_slice(&tx);

    for counter in 0u8..64 {
        let nonce_hash = Zeroizing::new(tagged_hash(
            "TradeLayer/dlc/adaptor/nonce",
            &[
                &tbase[..],
                &public_x,
                &message,
                &compressed_adaptor,
                &[counter],
            ],
        ));
        let nonce = Zeroizing::new(reduce_scalar(*nonce_hash));
        if bool::from(nonce.is_zero()) {
            continue;
        }
        let r0_point = ProjectivePoint::GENERATOR * *nonce;
        let effective_point = r0_point + adaptor_point;
        if bool::from(effective_point.is_identity()) {
            continue;
        }
        let (rx, ry) = affine_coordinates(effective_point, "effective nonce")?;
        if ry[31] & 1 == 1 {
            continue;
        }
        let (r0x, r0y) = affine_coordinates(r0_point, "nonce point")?;
        let response = Zeroizing::new(*nonce + challenge(&rx, &public_x, &message) * *secret);
        // adaptorVerify rejects s0·G at infinity; take the next nonce instead.
        if bool::from(response.is_zero()) {
            continue;
        }
        let response_bytes = Zeroizing::new(response.to_bytes());
        return Ok(Presignature {
            kind: PRESIGNATURE_KIND,
            rx: hex::encode(rx),
            s0: hex::encode(&response_bytes[..]),
            r0x: hex::encode(r0x),
            r0y: hex::encode(r0y),
            tx: hex::encode(tx),
            ty: hex::encode(ty),
        });
    }
    Err("failed to derive an even-y adaptor nonce".to_owned())
}

fn validate_access_verifier(path: &Path, expected_digest: &str) -> Result<()> {
    decode_hex_32(expected_digest, "DPAPI access-verifier digest")?;
    let metadata =
        fs::symlink_metadata(path).map_err(|error| format!("DPAPI access verifier: {error}"))?;
    if !path.is_absolute()
        || !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > 65_536
    {
        return Err(
            "DPAPI access verifier must be a bounded absolute regular non-symlink file".to_owned(),
        );
    }
    let bytes = fs::read(path).map_err(|error| format!("DPAPI access verifier: {error}"))?;
    if sha256_hex(&bytes) != expected_digest {
        return Err(
            "DPAPI access-verifier digest differs from the audited launch argument".to_owned(),
        );
    }
    Ok(())
}

fn validate_windows_sid(value: &str) -> Result<()> {
    if value.len() < 7 || value.len() > 184 || !value.starts_with("S-1-") {
        return Err("expected Windows account SID is malformed".to_owned());
    }
    let mut components = value.split('-');
    if components.next() != Some("S") || components.next() != Some("1") {
        return Err("expected Windows account SID is malformed".to_owned());
    }
    let remaining: Vec<&str> = components.collect();
    if remaining.len() < 2
        || remaining.iter().any(|component| {
            component.is_empty() || !component.bytes().all(|byte| byte.is_ascii_digit())
        })
    {
        return Err("expected Windows account SID is malformed".to_owned());
    }
    Ok(())
}

fn reject_plaintext_key_files(key_directory: &Path) -> Result<()> {
    for entry in fs::read_dir(key_directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "key directory contains a non-Unicode filename".to_owned())?;
        if name.to_ascii_lowercase().ends_with(".key") {
            return Err(
                "plaintext .key files are forbidden; provision DPAPI key blobs only".to_owned(),
            );
        }
    }
    Ok(())
}

fn system_directory() -> Result<PathBuf> {
    let mut buffer = vec![0u16; 261];
    loop {
        let capacity = u32::try_from(buffer.len()).map_err(|error| error.to_string())?;
        // SAFETY: buffer is a live, writable u16 buffer of exactly `capacity`
        // elements; the call writes at most that many.
        let length = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), capacity) } as usize;
        if length == 0 {
            return Err(format!(
                "could not locate the Windows system directory: {}",
                io::Error::last_os_error()
            ));
        }
        if length < buffer.len() {
            buffer.truncate(length);
            return Ok(PathBuf::from(OsString::from_wide(&buffer)));
        }
        // Too small: `length` is the required size including the terminator.
        if length > 32_768 {
            return Err("Windows system directory path is too long".to_owned());
        }
        buffer.resize(length, 0);
    }
}

// MAIN-5: the system directory comes from the OS, not from SystemRoot or
// WINDIR, which whoever starts the signer controls.
fn powershell_path() -> Result<(PathBuf, PathBuf)> {
    let system_directory = system_directory()?;
    let system_root = system_directory
        .parent()
        .filter(|root| root.is_absolute())
        .ok_or_else(|| "Windows system directory has no parent".to_owned())?
        .to_path_buf();
    let executable = system_directory
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let metadata = fs::symlink_metadata(&executable)
        .map_err(|error| format!("Windows PowerShell: {error}"))?;
    if !executable.is_absolute() || !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(
            "Windows PowerShell must be an absolute regular non-symlink executable".to_owned(),
        );
    }
    Ok((executable, system_root))
}

fn verify_dpapi_key_access(
    blob_path: &Path,
    verifier_path: &Path,
    expected_account_sid: &str,
    name: &str,
) -> Result<()> {
    let (powershell, system_root) = powershell_path()?;
    let output = Command::new(powershell)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(verifier_path)
        .arg("-BlobPath")
        .arg(blob_path)
        .arg("-ExpectedAccountSid")
        .arg(expected_account_sid)
        .env_clear()
        .env("SystemRoot", &system_root)
        .env("WINDIR", &system_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| format!("{name} DPAPI helper failed to start: {error}"))?;
    if !output.stdout.is_empty() || output.stderr.len() > 4096 {
        return Err(format!("{name} DPAPI access-verifier output was invalid"));
    }
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "{name} DPAPI access verification failed: {}",
            detail.trim()
        ));
    }
    Ok(())
}

struct LocalDpapiSecret {
    blob: DataBlob,
    locked: bool,
}

impl LocalDpapiSecret {
    fn new(blob: DataBlob) -> Self {
        Self {
            blob,
            locked: false,
        }
    }

    fn lock(&mut self, name: &str) -> Result<()> {
        // SAFETY: the successful DPAPI call returned blob.length live bytes.
        // The allocation remains owned by secret until Drop.
        let status = unsafe { VirtualLock(self.blob.data.cast(), self.blob.length as usize) };
        if status == 0 {
            return Err(format!(
                "{name} DPAPI output could not be locked in memory: {}",
                io::Error::last_os_error()
            ));
        }
        self.locked = true;
        Ok(())
    }
}

impl Drop for LocalDpapiSecret {
    fn drop(&mut self) {
        if !self.blob.data.is_null() {
            // SAFETY: CryptUnprotectData allocated cbData bytes with LocalAlloc and
            // transferred ownership through this DATA_BLOB. This guard owns it once.
            unsafe {
                ptr::write_bytes(self.blob.data, 0, self.blob.length as usize);
                if self.locked {
                    let _ = VirtualUnlock(self.blob.data.cast(), self.blob.length as usize);
                }
                let _ = LocalFree(self.blob.data.cast());
            }
        }
    }
}

struct LockedSecret(Box<[u8; 32]>);

impl LockedSecret {
    fn zeroed(name: &str) -> Result<Self> {
        let mut secret = Box::new([0u8; 32]);
        // SAFETY: secret owns a stable 32-byte heap allocation for this guard's lifetime.
        let status = unsafe { VirtualLock(secret.as_ptr().cast(), secret.len()) };
        if status == 0 {
            let error = io::Error::last_os_error();
            secret.zeroize();
            return Err(format!("{name} could not be locked in memory: {error}"));
        }
        Ok(Self(secret))
    }
}

impl Deref for LockedSecret {
    type Target = [u8; 32];

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl Drop for LockedSecret {
    fn drop(&mut self) {
        self.0.zeroize();
        // SAFETY: this is the same live allocation successfully passed to VirtualLock.
        unsafe {
            let _ = VirtualUnlock(self.0.as_ptr().cast(), self.0.len());
        }
    }
}

fn unprotect_dpapi_secret(
    blob_path: &Path,
    verifier_path: &Path,
    expected_account_sid: &str,
    name: &str,
) -> Result<LockedSecret> {
    let metadata = fs::symlink_metadata(blob_path).map_err(|error| format!("{name}: {error}"))?;
    if !blob_path.is_absolute()
        || !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() < 64
        || metadata.len() > 4096
    {
        return Err(format!(
            "{name} must be a bounded absolute regular non-symlink DPAPI blob"
        ));
    }
    verify_dpapi_key_access(blob_path, verifier_path, expected_account_sid, name)?;
    let mut protected =
        Zeroizing::new(fs::read(blob_path).map_err(|error| format!("{name} DPAPI blob: {error}"))?);
    let input_length = u32::try_from(protected.len())
        .map_err(|_| format!("{name} DPAPI blob length is invalid"))?;
    let input = DataBlob {
        length: input_length,
        data: protected.as_mut_ptr(),
    };
    let mut output = DataBlob {
        length: 0,
        data: ptr::null_mut(),
    };
    // SAFETY: input points to input.cbData live bytes, output is initialized for
    // CryptUnprotectData, all optional pointers are null, and output is owned below.
    let status = unsafe {
        CryptUnprotectData(
            &input,
            ptr::null_mut(),
            ptr::null(),
            ptr::null(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if status == 0 {
        return Err(format!(
            "{name} native DPAPI decryption failed: {}",
            io::Error::last_os_error()
        ));
    }
    let mut output = LocalDpapiSecret::new(output);
    if output.blob.length != 32 || output.blob.data.is_null() {
        return Err(format!("{name} DPAPI blob did not contain a 32-byte key"));
    }
    output.lock(name)?;
    let mut secret = LockedSecret::zeroed(name)?;
    // SAFETY: the successful API call returned exactly 32 live bytes and secret
    // owns a distinct 32-byte destination. LocalDpapiSecret remains alive here.
    unsafe { ptr::copy_nonoverlapping(output.blob.data, secret.0.as_mut_ptr(), 32) };
    Ok(secret)
}

fn runtime_identity(
    key_directory: &Path,
    access_verifier_path: &Path,
    expected_account_sid: &str,
) -> Result<(SigningKey, String)> {
    let seed = unprotect_dpapi_secret(
        &key_directory.join("runtime-identity.key.dpapi"),
        access_verifier_path,
        expected_account_sid,
        "runtime identity seed",
    )?;
    let signing_key = SigningKey::from_bytes(&seed);
    drop(seed);
    let mut spki = Vec::with_capacity(44);
    spki.extend_from_slice(&ED25519_SPKI_PREFIX);
    spki.extend_from_slice(signing_key.verifying_key().as_bytes());
    Ok((signing_key, sha256_hex(&spki)))
}

fn validated_key_directory(value: &str) -> Result<PathBuf> {
    let key_directory = PathBuf::from(value);
    let metadata = fs::symlink_metadata(&key_directory).map_err(|error| error.to_string())?;
    if !key_directory.is_absolute() || !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("key directory must be an existing absolute directory".to_owned());
    }
    reject_plaintext_key_files(&key_directory)?;
    Ok(key_directory)
}

fn describe_dpapi_keyset(arguments: &[String]) -> Result<()> {
    if arguments.len() != 7 {
        return Err(
            "usage: utxoref-dlc-signer --describe-dpapi-keyset <absolute-key-directory> <absolute-dpapi-access-verifier> <access-verifier-sha256> <expected-windows-account-sid> <expected-executable-sha256>"
                .to_owned(),
        );
    }
    let key_directory = validated_key_directory(&arguments[2])?;
    let access_verifier_path = Path::new(&arguments[3]);
    validate_access_verifier(access_verifier_path, &arguments[4])?;
    validate_windows_sid(&arguments[5])?;
    let executable_digest = verified_executable_digest(&arguments[6])?;
    let signer_secret = unprotect_dpapi_secret(
        &key_directory.join("signer-candidate.key.dpapi"),
        access_verifier_path,
        &arguments[5],
        "DLC signer candidate key",
    )?;
    let signer_scalar = Zeroizing::new(scalar_from_bytes(
        &signer_secret,
        "DLC signer candidate key",
    )?);
    let (signer_x, _) = affine_coordinates(
        ProjectivePoint::GENERATOR * *signer_scalar,
        "DLC signer public key",
    )?;
    let (runtime_key, runtime_identity_key_id) =
        runtime_identity(&key_directory, access_verifier_path, &arguments[5])?;
    let mut runtime_spki = Vec::with_capacity(44);
    runtime_spki.extend_from_slice(&ED25519_SPKI_PREFIX);
    runtime_spki.extend_from_slice(runtime_key.verifying_key().as_bytes());
    let description = serde_json::json!({
        "schema": "utxoref_dlc_dpapi_keyset_public_v1",
        "signerPubkeyX": hex::encode(signer_x),
        "runtimeIdentityKeyId": runtime_identity_key_id,
        "runtimeIdentityPublicKeySpki": BASE64.encode(runtime_spki),
        "executableSha256": executable_digest
    });
    let output = serde_json::to_vec(&description).map_err(|error| error.to_string())?;
    io::stdout()
        .write_all(&output)
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn run() -> Result<()> {
    apply_process_mitigations()?;
    let arguments: Vec<String> = env::args().collect();
    if arguments.get(1).map(String::as_str) == Some("--describe-dpapi-keyset") {
        return describe_dpapi_keyset(&arguments);
    }
    if arguments.len() != 8 {
        return Err(
            "usage: utxoref-dlc-signer <absolute-key-directory> <absolute-validator-policy> <policy-sha256> <absolute-dpapi-access-verifier> <access-verifier-sha256> <expected-windows-account-sid> <expected-executable-sha256>"
                .to_owned(),
        );
    }
    let key_directory = validated_key_directory(&arguments[1])?;
    let validator_policy = load_validator_policy(Path::new(&arguments[2]), &arguments[3])?;
    let access_verifier_path = Path::new(&arguments[4]);
    validate_access_verifier(access_verifier_path, &arguments[5])?;
    validate_windows_sid(&arguments[6])?;
    let executable_digest = verified_executable_digest(&arguments[7])?;
    let mut input = Vec::new();
    io::stdin()
        .take(65_537)
        .read_to_end(&mut input)
        .map_err(|error| error.to_string())?;
    if input.len() > 65_536 {
        return Err("request exceeds 65536 bytes".to_owned());
    }
    let verified_envelope = verify_process_envelope(&input)?;
    let challenge = verified_envelope.challenge;
    let request_digest = verified_envelope.request_digest;
    let verified = verify_request(&verified_envelope.request, &validator_policy)?;
    // MAIN-5: refuse an already-consumed authorization before writing a clock
    // observation. The create-new markers in consume_authorization stay the
    // authoritative check; the clock store compacts itself after each write.
    reject_consumed_authorization(&key_directory, &verified)?;
    let (runtime_key, identity_key_id) =
        runtime_identity(&key_directory, access_verifier_path, &arguments[6])?;
    let guarded_now = guard_signer_clock(
        &key_directory,
        &runtime_key,
        &identity_key_id,
        current_unix_seconds,
    )?;
    verify_authorization_freshness(verified.issued_at, verified.expires_at, guarded_now)?;
    consume_authorization(&key_directory, &verified)?;
    let key_path = key_directory.join(format!("{}.key.dpapi", verified.signer_pubkey));
    let secret_bytes = unprotect_dpapi_secret(
        &key_path,
        access_verifier_path,
        &arguments[6],
        "DLC signer key",
    )?;
    let secret_scalar = Zeroizing::new(scalar_from_bytes(&secret_bytes, "DLC signer key")?);
    let (derived_x, _) = affine_coordinates(
        ProjectivePoint::GENERATOR * *secret_scalar,
        "DLC signer public key",
    )?;
    if hex::encode(derived_x) != verified.signer_pubkey {
        return Err("DLC signer key does not match the authorized public key".to_owned());
    }
    let presignature = adaptor_sign(
        &secret_bytes,
        verified.message,
        &verified.adaptor_x,
        &verified.adaptor_y,
    )?;
    let presignature_value =
        serde_json::to_value(&presignature).map_err(|error| error.to_string())?;
    let mut signature_payload = Map::new();
    signature_payload.insert(
        "kind".to_owned(),
        Value::String(PROCESS_RESPONSE_KIND.to_owned()),
    );
    signature_payload.insert("challenge".to_owned(), Value::String(challenge.to_owned()));
    signature_payload.insert(
        "requestDigest".to_owned(),
        Value::String(request_digest.clone()),
    );
    signature_payload.insert(
        "executableSha256".to_owned(),
        Value::String(executable_digest.clone()),
    );
    signature_payload.insert(
        "presignatureDigest".to_owned(),
        Value::String(sha256_hex(canonical_json(&presignature_value)?.as_bytes())),
    );
    let signature = runtime_key.sign(canonical_json(&Value::Object(signature_payload))?.as_bytes());
    let response = serde_json::json!({
        "kind": PROCESS_RESPONSE_KIND,
        "challenge": challenge,
        "requestDigest": request_digest,
        "executableSha256": executable_digest,
        "identityKeyId": identity_key_id,
        "presignature": presignature,
        "signature": BASE64.encode(signature.to_bytes())
    });
    let output = serde_json::to_vec(&response).map_err(|error| error.to_string())?;
    io::stdout()
        .write_all(&output)
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        let _ = writeln!(io::stderr(), "{error}");
        std::process::exit(1);
    }
}
