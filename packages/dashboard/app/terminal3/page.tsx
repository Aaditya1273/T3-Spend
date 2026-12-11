"use client";

// /terminal3: the owner's Terminal 3 lane. Four panels, top to bottom:
//   1. Identity   · connect the embedded wallet to a T3N DID (SIWE relayed by the server)
//   2. Vault      · payees (name -> address, cap) and per-host credentials, sealed in the
//                   enclave. WRITE-ONLY by design: nothing stored here is ever read back.
//   3. Consent    · which functions the T3 Spend agent may call for you, and to which hosts
//   4. Activity   · what was done in your name, straight from the T3N activity log
// Every error shows the node's own message, reason and request id.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { api, type T3ActivityEntry, type T3Status, type T3VaultRecord } from "@/lib/api";
import { CopyButton } from "../components/Authority";
import { shortHex } from "../components/ui";
import { useRemit } from "../useRemit";

const body: React.CSSProperties = { color: "var(--body)", lineHeight: 1.5 };
const help: React.CSSProperties = { color: "var(--label)", fontSize: 12, lineHeight: 1.5 };
const inset: React.CSSProperties = {
  margin: "8px 0",
  padding: "10px 12px",
  background: "var(--float)",
  border: "1px solid var(--hairline)",
  borderLeft: "3px solid var(--accent)",
  borderRadius: 8,
  color: "var(--ink)",
  wordBreak: "break-all",
};
const row: React.CSSProperties = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 8 };
const input: React.CSSProperties = { flex: "1 1 120px", minWidth: 0 };

type PayeeRow = { name: string; address: string; max: string };
type CredRow = { host: string; header: string; value: string };

const credits = (base: number | undefined | null) => (base === null || base === undefined ? "–" : (base / 1_000_000).toFixed(2));
const when = (ms: number) => new Date(ms).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

export default function Terminal3Page() {
  const remit = useRemit();
  const { ready, authenticated, login } = remit;
  const [status, setStatus] = useState<T3Status | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await api.t3Status());
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (authenticated) void refresh();
  }, [authenticated, refresh]);

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setErr(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const connect = () =>
    act("connect", async () => {
      // 1. the sidecar opens a T3N session and the node challenges our wallet
      const { session_id, message } = await api.t3ConnectStart();
      // 2. the embedded wallet signs the SIWE text (silent · showWalletUIs is off)
      const signature = await remit.signMessage(message);
      // 3. the node verifies and returns the DID; first time also enrols + funds
      const s = await api.t3ConnectFinish(session_id, signature);
      setStatus(s);
      if (s.enrol_error) setErr(`Connected, but enrolment failed: ${s.enrol_error}`);
    });

  if (!ready) return <main className="narrow"><div className="panel" style={body}>Loading…</div></main>;
  if (!authenticated) {
    return (
      <main className="narrow">
        <div className="panel" style={{ textAlign: "center", padding: 40 }}>
          <h1>Terminal 3 Vault</h1>
          <p style={{ ...body, margin: "8px 0 18px" }}>Sign in to connect your private vault and decide what your agent may do with it.</p>
          <button className="dbtn" onClick={login} data-testid="login">Sign In</button>
        </div>
      </main>
    );
  }

  return (
    <main className="narrow" data-testid="terminal3">
      <p style={{ ...help, marginBottom: 8 }}><Link href="/">← Cards</Link></p>
      <h1>Terminal 3 Vault</h1>
      <p style={body}>
        Your payee book and API credentials live inside a Terminal 3 enclave, not on this server and never in a chat.
        Your agent asks the enclave <i>may I pay this payee this much?</i> and gets yes or no; it fetches APIs with your
        key injected inside the enclave and never sees it.
      </p>
      {err && <p className="err" data-testid="t3-error">{err}</p>}

      {status && !status.enabled && (
        <div className="panel"><p style={body}>The Terminal 3 lane is disabled on this server (no sidecar configured).</p></div>
      )}

      {/* ---- 1. identity ---- */}
      <div className="panel" data-testid="t3-identity">
        <h2>Identity</h2>
        {!status ? (
          <p style={body}>Loading…</p>
        ) : status.did ? (
          <>
            <p style={body}>
              Your Terminal 3 identity is bound to this wallet.{" "}
              {status.connected ? <span className="chip active">Session live</span> : <span className="chip frozen">Session closed</span>}
            </p>
            <p className="mono" style={inset}>{status.did}</p>
            <div style={row}>
              <CopyButton text={status.did} label="Copy DID" />
              {!status.connected && (
                <button className="dbtn" onClick={connect} disabled={!!busy} data-testid="t3-reconnect">
                  {busy === "connect" ? "Signing…" : "Reconnect"}
                </button>
              )}
              {status.connected && (
                <button className="mghost" onClick={() => act("disconnect", api.t3Disconnect)} disabled={!!busy}>Close session</button>
              )}
            </div>
            <p style={{ ...help, marginTop: 8 }}>
              Credits: <b>{credits(status.balance?.available)}</b> available
              {status.enrolled ? ` · welcome credit of ${status.funded_credits} moved to your DID` : " · not enrolled yet"}
              {status.agent_did ? ` · agent ${shortHex(status.agent_did.replace("did:t3n:", ""), 6, 4)}` : ""}
            </p>
            {!status.enrolled && (
              <button className="dbtn" style={{ marginTop: 8 }} onClick={() => act("enroll", api.t3Enroll)} disabled={!!busy}>
                {busy === "enroll" ? "Enrolling…" : "Retry enrolment"}
              </button>
            )}
          </>
        ) : (
          <>
            <p style={body}>
              Connect once: your embedded wallet signs a sign-in message from the Terminal 3 node and gets its own DID.
              No new account, no key to manage.
            </p>
            <button className="dbtn" onClick={connect} disabled={!!busy || !status.enabled} data-testid="t3-connect">
              {busy === "connect" ? "Signing with your wallet…" : "Connect Terminal 3"}
            </button>
          </>
        )}
      </div>

      {status?.did && (
        <>
          <VaultPanel connected={status.connected} busy={busy} act={act} onReconnect={connect} />
          <ConsentPanel status={status} busy={busy} act={act} />
          <ActivityPanel />
        </>
      )}
    </main>
  );
}

// ---------------------------------------------------------------------------

function VaultPanel({
  connected,
  busy,
  act,
  onReconnect,
}: {
  connected: boolean;
  busy: string | null;
  act: (label: string, fn: () => Promise<unknown>) => Promise<void>;
  onReconnect: () => Promise<void>;
}) {
  const [payees, setPayees] = useState<PayeeRow[]>([{ name: "", address: "", max: "" }]);
  const [creds, setCreds] = useState<CredRow[]>([{ host: "", header: "Authorization", value: "" }]);
  const [saved, setSaved] = useState<{ payees: number; credentials: number } | null>(null);

  const record = (): T3VaultRecord => {
    const r: T3VaultRecord = { payees: {}, credentials: {} };
    for (const p of payees) if (p.name.trim()) r.payees[p.name.trim()] = { address: p.address.trim(), max_per_tx: p.max.trim() };
    for (const c of creds) if (c.host.trim()) r.credentials[c.host.trim().toLowerCase()] = { header: c.header.trim(), value: c.value };
    return r;
  };

  const save = () =>
    act("vault", async () => {
      const res = await api.t3StoreVault(record());
      setSaved({ payees: res.payees, credentials: res.credentials });
      // credentials never linger in the page after they are sealed
      setCreds((cs) => cs.map((c) => ({ ...c, value: "" })));
    });

  const upd = <T,>(set: React.Dispatch<React.SetStateAction<T[]>>, i: number, patch: Partial<T>) =>
    set((rows) => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="panel" data-testid="t3-vault">
      <h2>Vault</h2>
      <p style={body}>
        Write-only by design: what you save here is sealed in the enclave and never shown again, not even to you.
        Saving replaces the whole record.
      </p>
      {!connected && (
        <p style={help}>
          Your session is closed · <a onClick={onReconnect} style={{ cursor: "pointer" }}>reconnect</a> to save or forget.
        </p>
      )}

      <h3 style={{ marginTop: 12 }}>Payees</h3>
      <p style={help}>Your agent pays these by name. The address stays in the enclave; the cap is per payment, in USDC.</p>
      {payees.map((p, i) => (
        <div style={row} key={`p${i}`}>
          <input style={{ ...input, flex: "1 1 100px" }} placeholder="name (e.g. landlord)" value={p.name} onChange={(e) => upd(setPayees, i, { name: e.target.value })} data-testid={`payee-name-${i}`} />
          <input style={{ ...input, flex: "2 1 220px" }} className="mono" placeholder="0x… address" value={p.address} onChange={(e) => upd(setPayees, i, { address: e.target.value })} data-testid={`payee-address-${i}`} />
          <input style={{ ...input, flex: "0 1 90px" }} placeholder="max / tx" value={p.max} onChange={(e) => upd(setPayees, i, { max: e.target.value })} data-testid={`payee-max-${i}`} />
          <button className="mghost" onClick={() => setPayees((rows) => rows.filter((_, j) => j !== i))} aria-label="remove payee">×</button>
        </div>
      ))}
      <button className="mghost" style={{ marginTop: 8 }} onClick={() => setPayees((rows) => [...rows, { name: "", address: "", max: "" }])}>+ payee</button>

      <h3 style={{ marginTop: 16 }}>API credentials</h3>
      <p style={help}>
        One per host. The enclave adds this header to requests your agent makes to that host · the agent only ever sees the response.
      </p>
      {creds.map((c, i) => (
        <div style={row} key={`c${i}`}>
          <input style={{ ...input, flex: "1 1 140px" }} placeholder="api.example.com" value={c.host} onChange={(e) => upd(setCreds, i, { host: e.target.value })} data-testid={`cred-host-${i}`} />
          <input style={{ ...input, flex: "0 1 120px" }} placeholder="header" value={c.header} onChange={(e) => upd(setCreds, i, { header: e.target.value })} />
          <input style={{ ...input, flex: "2 1 200px" }} type="password" autoComplete="off" placeholder="Bearer sk-…" value={c.value} onChange={(e) => upd(setCreds, i, { value: e.target.value })} data-testid={`cred-value-${i}`} />
          <button className="mghost" onClick={() => setCreds((rows) => rows.filter((_, j) => j !== i))} aria-label="remove credential">×</button>
        </div>
      ))}
      <button className="mghost" style={{ marginTop: 8 }} onClick={() => setCreds((rows) => [...rows, { host: "", header: "Authorization", value: "" }])}>+ credential</button>

      <div style={{ ...row, marginTop: 16 }}>
        <button className="dbtn" onClick={save} disabled={!!busy || !connected} data-testid="t3-vault-save">
          {busy === "vault" ? "Sealing…" : "Seal in enclave"}
        </button>
        <button className="mghost" onClick={() => act("forget", api.t3ForgetVault)} disabled={!!busy || !connected} data-testid="t3-vault-forget">
          Forget everything
        </button>
        {saved && <span style={help}>Sealed: {saved.payees} payee(s), {saved.credentials} credential(s).</span>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function ConsentPanel({
  status,
  busy,
  act,
}: {
  status: T3Status;
  busy: string | null;
  act: (label: string, fn: () => Promise<unknown>) => Promise<void>;
}) {
  const g = status.grant;
  const [resolve, setResolve] = useState(g?.functions.includes("resolve-payee") ?? true);
  const [fetch_, setFetch] = useState(g?.functions.includes("fetch") ?? true);
  const [hosts, setHosts] = useState((g?.allowed_hosts ?? []).join(", "));
  useEffect(() => {
    if (!g) return;
    setResolve(g.functions.includes("resolve-payee"));
    setFetch(g.functions.includes("fetch"));
    setHosts(g.allowed_hosts.join(", "));
  }, [g]);

  const grant = () =>
    act("grant", () =>
      api.t3Grant(
        [...(resolve ? ["resolve-payee"] : []), ...(fetch_ ? ["fetch"] : [])],
        hosts.split(/[,\s]+/).map((h) => h.trim().toLowerCase()).filter(Boolean),
      ),
    );

  return (
    <div className="panel" data-testid="t3-consent">
      <h2>Agent consent</h2>
      <p style={body}>
        A Member Delegation grant on the Terminal 3 node. The T3 Spend agent can call only the functions you tick, only for
        you, and only reach the hosts you list. Revoke at any time; the node refuses the next call before the enclave runs.
      </p>
      {g ? (
        <p style={help} data-testid="t3-grant-live">
          Live grant: <b>{g.functions.join(", ")}</b>
          {g.allowed_hosts.length ? <> · hosts <b>{g.allowed_hosts.join(", ")}</b></> : " · no egress hosts"}
        </p>
      ) : (
        <p style={help} data-testid="t3-grant-none">No grant: the agent's <code>pay_payee</code> and <code>private_fetch</code> tools are hidden.</p>
      )}
      <label style={{ ...row, cursor: "pointer" }}>
        <input type="checkbox" checked={resolve} onChange={(e) => setResolve(e.target.checked)} data-testid="t3-fn-resolve" />
        <span><b>resolve-payee</b> · yes/no answers from the payee book (enables <code>pay_payee</code>)</span>
      </label>
      <label style={{ ...row, cursor: "pointer" }}>
        <input type="checkbox" checked={fetch_} onChange={(e) => setFetch(e.target.checked)} data-testid="t3-fn-fetch" />
        <span><b>fetch</b> · HTTPS calls with your credential injected (enables <code>private_fetch</code>)</span>
      </label>
      <div style={row}>
        <input style={{ ...input, flex: "1 1 260px" }} placeholder="allowed hosts, e.g. api.example.com, api.other.io" value={hosts} onChange={(e) => setHosts(e.target.value)} disabled={!fetch_} data-testid="t3-hosts" />
      </div>
      <div style={{ ...row, marginTop: 12 }}>
        <button className="dbtn" onClick={grant} disabled={!!busy || !status.connected || (!resolve && !fetch_)} data-testid="t3-grant">
          {busy === "grant" ? "Granting…" : g ? "Update grant" : "Grant"}
        </button>
        {g && (
          <button className="mghost" onClick={() => act("revoke", api.t3Revoke)} disabled={!!busy || !status.connected} data-testid="t3-revoke">
            {busy === "revoke" ? "Revoking…" : "Revoke"}
          </button>
        )}
        {!status.connected && <span style={help}>Reconnect to change consent.</span>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function ActivityPanel() {
  const [rows, setRows] = useState<T3ActivityEntry[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (before?: number) => {
    setLoading(true);
    try {
      const page = await api.t3Activity(before);
      setRows((r) => (before && r ? [...r, ...page.entries] : page.entries));
      setNext(page.next_seq);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="panel" data-testid="t3-activity">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
        <h2>Activity</h2>
        <button className="mghost" onClick={() => load()} disabled={loading}>Refresh</button>
      </div>
      <p style={help}>Every enclave call made by you or in your name, from the Terminal 3 activity log. Labels come from the contract; values never do.</p>
      {err && <p className="err">{err}</p>}
      {rows === null && !err && <p style={body}>Loading…</p>}
      {rows && rows.length === 0 && <p style={body}>Nothing yet. Seal a vault or let your agent call <code>pay_payee</code>.</p>}
      {rows && rows.length > 0 && (
        <div className="alist num" style={{ marginTop: 8 }}>
          {rows.map((e) => {
            const ok = e.outcome === "success";
            const labels = Object.entries(e.custom ?? {}).filter(([k]) => k !== "spend_op");
            return (
              <div className="arow" key={e.seq_no} data-testid={`t3-act-${e.seq_no}`}>
                <span className="a-time">{when(e.timestamp_ms)}</span>
                <span>
                  <div className="a-name">{e.custom?.spend_op ?? e.function}</div>
                  <div className="a-sub">{e.caller_type === "agent" ? `agent ${shortHex(e.actor.replace("did:t3n:", ""), 6, 4)}` : "you"}</div>
                </span>
                <span><span className="railchip">{e.function}</span></span>
                <span className="a-amt" style={{ fontSize: 12 }}>{labels.map(([k, v]) => `${k}=${v}`).join(" ")}</span>
                <span className={`a-state${ok ? "" : " blocked"}`}><span className="gdot" />{ok ? "Success" : e.outcome}</span>
                <span className="a-rcpt">#{e.seq_no}</span>
              </div>
            );
          })}
        </div>
      )}
      {next !== null && (
        <button className="mghost" style={{ marginTop: 8 }} onClick={() => load(next)} disabled={loading}>
          {loading ? "Loading…" : "Load older"}
        </button>
      )}
    </div>
  );
}
