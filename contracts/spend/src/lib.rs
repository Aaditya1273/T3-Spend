//! `z:<tenant>:spend` — T3 Spend's private vault. The card owner stores their payee
//! book and per-host API credentials; an agent they grant can ask "may I pay this
//! payee this much?" (yes/no + the address for the server) and make HTTP calls that
//! the enclave authenticates with the owner's credential. The agent, the LLM and
//! the T3 Spend server never see a credential.
//!
//! Map (create it before first use, read/write for this contract only):
//! - `spend-vault`: `hex(owner DID)` → the owner's `VaultRecord` as JSON.

pub const CONTRACT_VERSION: &str = "0.1.0";

pub mod logic;

#[cfg(target_arch = "wasm32")]
mod guest {
    use serde_json::json;

    use super::logic::{self, Method, VaultError, VaultRecord};

    wit_bindgen::generate!({
        world: "spend",
        path: "wit",
        generate_all,
    });

    use exports::z::spend::contracts::{GenericInput, Guest};
    use host::interfaces::{http, http_with_placeholders as hwp, kv_store, logging};
    use host::tenant::tenant_context;

    fn vault_map() -> String {
        format!("z:{}:{}", hex::encode(tenant_context::tenant_did()), logic::VAULT_MAP_TAIL)
    }

    fn input(req: &GenericInput) -> Result<&[u8], String> {
        req.input.as_deref().ok_or_else(|| VaultError::InvalidInput("missing input".to_string()).to_string())
    }

    fn reply(value: serde_json::Value) -> Result<Vec<u8>, String> {
        serde_json::to_vec(&value).map_err(|e| e.to_string())
    }

    fn load_record() -> Result<VaultRecord, String> {
        let key = logic::subject_key(tenant_context::calling_user_did().as_deref()).map_err(|e| e.to_string())?;
        let bytes = kv_store::get(&vault_map(), &key)?.ok_or_else(|| VaultError::NoRecord.to_string())?;
        serde_json::from_slice(&bytes).map_err(|_| VaultError::CorruptRecord.to_string())
    }

    fn verb(m: Method) -> http::Verb {
        match m {
            Method::Get => http::Verb::Get,
            Method::Post => http::Verb::Post,
            Method::Put => http::Verb::Put,
            Method::Patch => http::Verb::Patch,
            Method::Delete => http::Verb::Delete,
        }
    }

    fn verb_p(m: Method) -> hwp::Verb {
        match m {
            Method::Get => hwp::Verb::Get,
            Method::Post => hwp::Verb::Post,
            Method::Put => hwp::Verb::Put,
            Method::Patch => hwp::Verb::Patch,
            Method::Delete => hwp::Verb::Delete,
        }
    }

    fn placeholder_error(e: hwp::HttpError) -> String {
        match e {
            hwp::HttpError::EgressDenied(h) => format!("egress denied for host {h}: the owner's grant does not allow it"),
            hwp::HttpError::PlaceholderDenied(m) => format!("placeholder not allowed: {m}"),
            hwp::HttpError::PlaceholderUnknown(f) => format!("the owner's profile has no value for {f}"),
            hwp::HttpError::PlaceholderNoUserContext => "placeholders need a delegated call with pii_did".to_string(),
            hwp::HttpError::UpstreamError(r) => format!("upstream error: {r}"),
        }
    }

    struct Component;

    impl Guest for Component {
        fn store(req: GenericInput) -> Result<Vec<u8>, String> {
            let key = logic::self_only_key(tenant_context::calling_user_did().as_deref(), tenant_context::is_delegated())
                .map_err(|e| e.to_string())?;
            let record = logic::parse_record(input(&req)?).map_err(|e| e.to_string())?;
            let bytes = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
            kv_store::put(&vault_map(), &key, &bytes)?;
            // Never log a value, only that something happened.
            logging::info("store: vault record saved")?;
            reply(json!({
                "stored": true,
                "payees": record.payees.len(),
                "credentials": record.credentials.len(),
                "custom": { "spend_op": "store" },
            }))
        }

        fn forget(_req: GenericInput) -> Result<Vec<u8>, String> {
            let key = logic::self_only_key(tenant_context::calling_user_did().as_deref(), tenant_context::is_delegated())
                .map_err(|e| e.to_string())?;
            let deleted = kv_store::delete(&vault_map(), &key)?;
            logging::info("forget: vault record deleted")?;
            reply(json!({ "deleted": deleted, "custom": { "spend_op": "forget" } }))
        }

        fn resolve_payee(req: GenericInput) -> Result<Vec<u8>, String> {
            let ask = logic::parse_resolve(input(&req)?).map_err(|e| e.to_string())?;
            let res = match load_record() {
                Ok(record) => logic::resolve(&record, &ask),
                // an owner with no vault yet is a refusal the agent can relay, not a crash
                Err(e) if e == VaultError::NoRecord.to_string() => {
                    logic::Resolution { allowed: false, address: None, reason: Some("no_vault") }
                }
                Err(e) => return Err(e),
            };
            // `custom` is lifted off the response by the node and stored as labels on
            // this call's activity-log entry: the owner sees allowed/denied, never a name.
            let mut out = serde_json::to_value(&res).map_err(|e| e.to_string())?;
            out["custom"] = json!({
                "spend_op": "resolve",
                "allowed": res.allowed.to_string(),
                "reason": res.reason.unwrap_or("ok"),
            });
            reply(out)
        }

        fn fetch(req: GenericInput) -> Result<Vec<u8>, String> {
            let f = logic::parse_fetch(input(&req)?).map_err(|e| e.to_string())?;
            let record = load_record()?;
            let cred = record.credentials.get(&f.host);
            let headers = logic::inject(f.headers.clone(), cred);
            let payload = f.body.as_ref().map(|b| b.as_bytes().to_vec());
            let (code, body) = if logic::needs_placeholders(f.body.as_deref()) {
                let r = hwp::call(&hwp::Request { method: verb_p(f.method), url: f.url.clone(), headers: Some(headers), payload })
                    .map_err(placeholder_error)?;
                (r.code, r.payload)
            } else {
                let r = http::call(&http::Request { method: verb(f.method), url: f.url.clone(), headers: Some(headers), payload })?;
                (r.code, r.payload)
            };
            logging::info(&format!("fetch: {} {} -> {}", f.host, if cred.is_some() { "with credential" } else { "no credential" }, code))?;
            reply(json!({
                "status": code,
                "body": logic::present_body(&body, cred),
                "custom": {
                    "spend_op": "fetch",
                    "host": f.host,
                    "credential": cred.is_some().to_string(),
                    "status": code.to_string(),
                },
            }))
        }
    }

    export!(Component);
}
