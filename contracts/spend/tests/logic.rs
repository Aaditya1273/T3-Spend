use z_spend::logic::*;

const OWNER: &[u8] = &[0x11; 20];

fn record() -> VaultRecord {
    parse_record(
        br#"{
          "payees": {
            "landlord": { "address": "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01", "max_per_tx": "500" },
            "coffee":   { "address": "0x0000000000000000000000000000000000000002", "max_per_tx": "7.50" }
          },
          "credentials": {
            "API.Example.com": { "header": "Authorization", "value": "Bearer sk-live-secret" }
          }
        }"#,
    )
    .expect("example record is valid")
}

#[test]
fn record_normalizes_address_and_host_case() {
    let r = record();
    assert_eq!(r.payees["landlord"].address, "0xabcdef0123456789abcdef0123456789abcdef01");
    assert!(r.credentials.contains_key("api.example.com"));
}

#[test]
fn record_rejects_bad_shapes() {
    assert!(parse_record(br#"{"payees":{"x":{"address":"0x12","max_per_tx":"1"}}}"#).is_err());
    assert!(parse_record(br#"{"payees":{"x":{"address":"0x0000000000000000000000000000000000000002","max_per_tx":"1.1234567"}}}"#).is_err());
    assert!(parse_record(br#"{"credentials":{"not a host":{"header":"X","value":"v"}}}"#).is_err());
    assert!(parse_record(br#"{"credentials":{"a.com":{"header":"X","value":"line1\nline2"}}}"#).is_err());
    assert!(parse_record(br#"{"unknown":1}"#).is_err());
    assert_eq!(parse_record(b"{}").unwrap(), VaultRecord::default());
}

#[test]
fn owner_only_functions_refuse_delegated_callers() {
    assert_eq!(self_only_key(None, false), Err(VaultError::NoCallingUser));
    assert_eq!(self_only_key(Some(OWNER), true), Err(VaultError::DelegatedCallerNotAllowed));
    assert_eq!(self_only_key(Some(OWNER), false).unwrap(), subject_key(Some(OWNER)).unwrap());
    assert_eq!(record_key(OWNER), b"1111111111111111111111111111111111111111".to_vec());
}

#[test]
fn resolve_answers_yes_no_and_returns_address_only_when_allowed() {
    let r = record();
    let ask = |payee: &str, amount: &str| resolve(&r, &ResolveInput { payee: payee.into(), amount: amount.into() });
    let ok = ask("landlord", "500");
    assert!(ok.allowed);
    assert_eq!(ok.address.as_deref(), Some("0xabcdef0123456789abcdef0123456789abcdef01"));
    let over = ask("coffee", "7.500001");
    assert_eq!(over, Resolution { allowed: false, address: None, reason: Some("over_payee_max") });
    assert_eq!(ask("coffee", "7.50").allowed, true);
    assert_eq!(ask("nobody", "1").reason, Some("unknown_payee"));
    assert_eq!(ask("coffee", "0").reason, Some("invalid_amount"));
    assert_eq!(ask("coffee", "1e3").reason, Some("invalid_amount"));
}

#[test]
fn atoms_parse_exactly() {
    assert_eq!(parse_atoms("1.50"), Some(1_500_000));
    assert_eq!(parse_atoms("0.000001"), Some(1));
    assert_eq!(parse_atoms("12"), Some(12_000_000));
    assert_eq!(parse_atoms(".5"), None);
    assert_eq!(parse_atoms("1."), Some(1_000_000));
    assert_eq!(parse_atoms("-1"), None);
}

#[test]
fn fetch_input_is_https_only_and_credential_header_wins() {
    let f = parse_fetch(br#"{"url":"https://API.example.com:443/v1/x?y=1","method":"post","headers":{"Authorization":"Bearer attacker","Accept":"*/*"},"body":"{}"}"#)
        .unwrap();
    assert_eq!(f.host, "api.example.com");
    assert_eq!(f.method, Method::Post);
    let r = record();
    let hdrs = inject(f.headers.clone(), r.credentials.get(&f.host));
    assert_eq!(hdrs.iter().filter(|(k, _)| k.eq_ignore_ascii_case("authorization")).count(), 1);
    assert!(hdrs.contains(&("Authorization".to_string(), "Bearer sk-live-secret".to_string())));
    assert!(parse_fetch(br#"{"url":"http://api.example.com/"}"#).is_err());
    assert!(parse_fetch(br#"{"url":"https://user@api.example.com/"}"#).is_err());
    assert!(parse_fetch(br#"{"url":"https://api.example.com/","method":"TRACE"}"#).is_err());
    assert_eq!(host_of("https://a.b.c/path"), Some("a.b.c".into()));
    assert_eq!(host_of("https://a.b.c:8443"), Some("a.b.c".into()));
}

#[test]
fn response_body_never_echoes_the_credential() {
    let r = record();
    let cred = r.credentials.get("api.example.com");
    let out = present_body(b"token was Bearer sk-live-secret ok", cred);
    assert_eq!(out, "token was [redacted] ok");
    let big = vec![b'a'; MAX_BODY_BYTES + 10];
    assert!(present_body(&big, None).ends_with("[truncated 10 bytes]"));
    assert!(needs_placeholders(Some("hi {{profile.email}}")));
    assert!(!needs_placeholders(Some("hi {{secrets.x}}")));
}
