//! Pure logic for the spend vault: record validation, the yes/no payee check and
//! the fetch request shaping. Nothing here touches the host, so it all runs under
//! `cargo test --target x86_64-unknown-linux-gnu`.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

pub const VAULT_MAP_TAIL: &str = "spend-vault";
pub const MAX_PAYEES: usize = 64;
pub const MAX_CREDENTIALS: usize = 32;
pub const MAX_CREDENTIAL_BYTES: usize = 4096;
pub const MAX_BODY_BYTES: usize = 32 * 1024;
pub const USDC_DECIMALS: u32 = 6;

/// One named recipient. The agent pays by name; it never learns the address.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Payee {
    /// `0x` + 40 hex, stored lowercase.
    pub address: String,
    /// Per-payment ceiling, USDC decimal string ("25" or "12.50").
    pub max_per_tx: String,
}

/// One per-host credential the enclave injects into outbound requests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Credential {
    /// Header name, e.g. `Authorization` or `X-API-Key`.
    pub header: String,
    /// Full header value, e.g. `Bearer sk-...`. Never leaves the enclave.
    pub value: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultRecord {
    #[serde(default)]
    pub payees: BTreeMap<String, Payee>,
    /// Keyed by lowercase hostname (no port, no scheme).
    #[serde(default)]
    pub credentials: BTreeMap<String, Credential>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VaultError {
    NoCallingUser,
    DelegatedCallerNotAllowed,
    InvalidInput(String),
    InvalidRecord(String),
    NoRecord,
    CorruptRecord,
}

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            VaultError::NoCallingUser => write!(f, "no calling user; call through an authenticated T3N session"),
            VaultError::DelegatedCallerNotAllowed => write!(f, "only the owner can do this for themselves; an agent cannot"),
            VaultError::InvalidInput(m) => write!(f, "invalid input: {m}"),
            VaultError::InvalidRecord(m) => write!(f, "invalid vault record: {m}"),
            VaultError::NoRecord => write!(f, "no vault record for this owner; store one from the dashboard first"),
            VaultError::CorruptRecord => write!(f, "stored vault record is not readable"),
        }
    }
}

// ---------------------------------------------------------------------------
// Caller rules
// ---------------------------------------------------------------------------

/// `store` / `forget`: the owner only. On a delegated call the host sets
/// `calling-user-did` to the owner (`pii_did`) and `is-delegated` to true, so an
/// agent could otherwise write its owner's record. Refuse.
pub fn self_only_key(calling_user: Option<&[u8]>, is_delegated: bool) -> Result<Vec<u8>, VaultError> {
    let user = calling_user.ok_or(VaultError::NoCallingUser)?;
    if is_delegated {
        return Err(VaultError::DelegatedCallerNotAllowed);
    }
    Ok(record_key(user))
}

/// `resolve-payee` / `fetch`: the owner, or an agent they granted. The host pins
/// `calling-user-did` to the owner on a delegated call, so an agent can only ever
/// reach the record of whoever granted it.
pub fn subject_key(calling_user: Option<&[u8]>) -> Result<Vec<u8>, VaultError> {
    calling_user.map(record_key).ok_or(VaultError::NoCallingUser)
}

pub fn record_key(did: &[u8]) -> Vec<u8> {
    hex::encode(did).into_bytes()
}

// ---------------------------------------------------------------------------
// Record validation
// ---------------------------------------------------------------------------

pub fn parse_record(bytes: &[u8]) -> Result<VaultRecord, VaultError> {
    // serde's message can quote the offending value, so only its position is passed on.
    let record: VaultRecord = serde_json::from_slice(bytes).map_err(|e| {
        VaultError::InvalidRecord(format!("not a vault record (line {}, column {})", e.line(), e.column()))
    })?;
    // case-fold first so "API.Example.com" and "0xAbC..." are accepted and stored canonically
    let record = normalize(record);
    validate_record(&record)?;
    Ok(record)
}

fn normalize(mut r: VaultRecord) -> VaultRecord {
    for p in r.payees.values_mut() {
        p.address = p.address.to_ascii_lowercase();
    }
    let creds = std::mem::take(&mut r.credentials);
    r.credentials = creds.into_iter().map(|(h, c)| (h.to_ascii_lowercase(), c)).collect();
    r
}

fn validate_record(r: &VaultRecord) -> Result<(), VaultError> {
    let bad = |m: String| Err(VaultError::InvalidRecord(m));
    if r.payees.len() > MAX_PAYEES {
        return bad(format!("too many payees (max {MAX_PAYEES})"));
    }
    if r.credentials.len() > MAX_CREDENTIALS {
        return bad(format!("too many credentials (max {MAX_CREDENTIALS})"));
    }
    for (name, p) in &r.payees {
        if !is_payee_name(name) {
            return bad(format!("payee name {name:?} must be 1-64 chars of letters, digits, space, _ . -"));
        }
        if !is_eth_address(&p.address) {
            return bad(format!("payee {name:?}: address must be 0x + 40 hex"));
        }
        if parse_atoms(&p.max_per_tx).is_none() {
            return bad(format!("payee {name:?}: max_per_tx must be a USDC amount with up to 6 decimals"));
        }
    }
    for (host, c) in &r.credentials {
        if !is_hostname(host) {
            return bad(format!("credential host {host:?} must be a bare lowercase hostname"));
        }
        if !is_header_name(&c.header) {
            return bad(format!("credential for {host}: header name is not a valid HTTP token"));
        }
        if c.value.is_empty() || c.value.len() > MAX_CREDENTIAL_BYTES || c.value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
            return bad(format!("credential for {host}: value must be 1-{MAX_CREDENTIAL_BYTES} bytes, single line"));
        }
    }
    Ok(())
}

fn is_payee_name(s: &str) -> bool {
    (1..=64).contains(&s.chars().count())
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '_' || c == '.' || c == '-')
        && s.trim() == s
}

pub fn is_eth_address(s: &str) -> bool {
    s.len() == 42 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn is_hostname(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 253
        && s.split('.').all(|l| {
            !l.is_empty()
                && l.len() <= 63
                && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && !l.starts_with('-')
                && !l.ends_with('-')
        })
}

fn is_header_name(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// "12.5" -> 12_500_000 atoms. None when malformed or too precise.
pub fn parse_atoms(s: &str) -> Option<u128> {
    let (whole, frac) = match s.split_once('.') {
        Some((w, f)) => (w, f),
        None => (s, ""),
    };
    if whole.is_empty() || whole.len() > 24 || !whole.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if frac.len() > USDC_DECIMALS as usize || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let scale = 10u128.pow(USDC_DECIMALS);
    let w: u128 = whole.parse().ok()?;
    let mut f: u128 = if frac.is_empty() { 0 } else { frac.parse().ok()? };
    f *= 10u128.pow(USDC_DECIMALS - frac.len() as u32);
    w.checked_mul(scale)?.checked_add(f)
}

// ---------------------------------------------------------------------------
// resolve-payee
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolveInput {
    pub payee: String,
    pub amount: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Resolution {
    pub allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

pub fn parse_resolve(bytes: &[u8]) -> Result<ResolveInput, VaultError> {
    serde_json::from_slice(bytes).map_err(|_| VaultError::InvalidInput("expected { payee, amount }".into()))
}

pub fn resolve(record: &VaultRecord, input: &ResolveInput) -> Resolution {
    let deny = |reason| Resolution { allowed: false, address: None, reason: Some(reason) };
    let Some(amount) = parse_atoms(&input.amount) else { return deny("invalid_amount") };
    if amount == 0 {
        return deny("invalid_amount");
    }
    let Some(p) = record.payees.get(&input.payee) else { return deny("unknown_payee") };
    // validated at store time, so a parse failure here means a corrupt record: fail closed
    let Some(max) = parse_atoms(&p.max_per_tx) else { return deny("corrupt_record") };
    if amount > max {
        return deny("over_payee_max");
    }
    Resolution { allowed: true, address: Some(p.address.clone()), reason: None }
}

// ---------------------------------------------------------------------------
// fetch
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FetchWire {
    url: String,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    body: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct FetchInput {
    pub url: String,
    pub host: String,
    pub method: Method,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

pub fn parse_fetch(bytes: &[u8]) -> Result<FetchInput, VaultError> {
    let w: FetchWire =
        serde_json::from_slice(bytes).map_err(|_| VaultError::InvalidInput("expected { url, method?, headers?, body? }".into()))?;
    let host = host_of(&w.url).ok_or_else(|| VaultError::InvalidInput("url must be https://host/...".into()))?;
    let method = match w.method.as_deref().map(|m| m.to_ascii_uppercase()).as_deref() {
        None | Some("GET") => Method::Get,
        Some("POST") => Method::Post,
        Some("PUT") => Method::Put,
        Some("PATCH") => Method::Patch,
        Some("DELETE") => Method::Delete,
        Some(_) => return Err(VaultError::InvalidInput("method must be GET, POST, PUT, PATCH or DELETE".into())),
    };
    let headers: Vec<(String, String)> = w.headers.unwrap_or_default().into_iter().collect();
    if headers.len() > 32 {
        return Err(VaultError::InvalidInput("too many headers (max 32)".into()));
    }
    for (k, v) in &headers {
        if !is_header_name(k) || v.len() > 4096 || v.bytes().any(|b| b == b'\r' || b == b'\n') {
            return Err(VaultError::InvalidInput(format!("bad header {k:?}")));
        }
    }
    if w.body.as_ref().is_some_and(|b| b.len() > MAX_BODY_BYTES) {
        return Err(VaultError::InvalidInput(format!("body too large (max {MAX_BODY_BYTES} bytes)")));
    }
    Ok(FetchInput { url: w.url, host, method, headers, body: w.body })
}

/// Lowercase host of an https URL, without port/userinfo. None for anything else.
pub fn host_of(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.contains('@') {
        return None; // userinfo is a classic credential-smuggling vector
    }
    let host = authority.rsplit_once(':').map_or(authority, |(h, port)| if port.bytes().all(|b| b.is_ascii_digit()) { h } else { authority });
    let host = host.to_ascii_lowercase();
    is_hostname(&host).then_some(host)
}

/// The caller's headers with the owner's credential set for this host. A caller
/// header with the same name is dropped: the enclave's value always wins, so an
/// agent cannot swap in a credential of its own choosing and cannot read the real one back.
pub fn inject(mut headers: Vec<(String, String)>, cred: Option<&Credential>) -> Vec<(String, String)> {
    if let Some(c) = cred {
        headers.retain(|(k, _)| !k.eq_ignore_ascii_case(&c.header));
        headers.push((c.header.clone(), c.value.clone()));
    }
    headers
}

pub fn needs_placeholders(body: Option<&str>) -> bool {
    body.is_some_and(|b| b.contains("{{profile."))
}

/// Response body as text, truncated, with any copy of the injected credential value
/// blanked out (an echoing upstream must not become a leak path).
pub fn present_body(bytes: &[u8], cred: Option<&Credential>) -> String {
    let cut = bytes.len().min(MAX_BODY_BYTES);
    let mut s = String::from_utf8_lossy(&bytes[..cut]).into_owned();
    if let Some(c) = cred {
        s = s.replace(&c.value, "[redacted]");
    }
    if bytes.len() > cut {
        s.push_str(&format!("\n...[truncated {} bytes]", bytes.len() - cut));
    }
    s
}
