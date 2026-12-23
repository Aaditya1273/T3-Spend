"use client";

// /admin/traction: the grant's evidence page. Admin token only (never a Privy session):
// unique owner DIDs, calls per DID, credits moved per DID, from the server's mirror of
// the Terminal 3 activity log. Demo rows are excluded server-side. CSV/JSON export.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";

const BASE = process.env.NEXT_PUBLIC_T3SPEND_API ?? "http://localhost:4070/api";
const body: React.CSSProperties = { color: "var(--body)", lineHeight: 1.5 };
const help: React.CSSProperties = { color: "var(--label)", fontSize: 12, lineHeight: 1.5 };

type PerDid = {
  did: string;
  calls: number;
  agent_calls: number;
  success: number;
  denied: number;
  functions: Record<string, number>;
  funded_credits: number;
  enrolled_at: number | null;
  first_ms: number;
  last_ms: number;
};
type Traction = {
  summary: Record<string, string | number>;
  per_did: PerDid[];
  recent: Array<{ seq_no: number; timestamp_ms: number; on_behalf_of: string; caller_type: string; function: string; outcome: string }>;
};

export default function TractionPage() {
  const [token, setToken] = useState("");
  const [data, setData] = useState<Traction | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    try {
      setToken(sessionStorage.getItem("t3spend-admin") ?? "");
    } catch {}
  }, []);

  const load = useCallback(async () => {
    setErr(null);
    try {
      const res = await fetch(`${BASE}/t3/traction`, { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
      const json = (await res.json()) as Traction & { error?: string; message?: string };
      if (!res.ok) throw new Error(json.message ?? json.error ?? `http ${res.status}`);
      setData(json);
      try {
        sessionStorage.setItem("t3spend-admin", token);
      } catch {}
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [token]);

  const download = async (format: "csv" | "json") => {
    const res = await fetch(`${BASE}/t3/traction?format=${format}`, { headers: { authorization: `Bearer ${token}` } });
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `t3spend-traction.${format}`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <main className="narrow" data-testid="traction">
      <p style={{ ...help, marginBottom: 8 }}><Link href="/">← Cards</Link></p>
      <h1>Traction</h1>
      <p style={body}>
        Real usage only: every row is a Terminal 3 activity-log entry mirrored from the node, grouped by the owner DID it ran
        for. Demo-mode rows are excluded. This is the evidence for the grant report.
      </p>
      <div className="panel">
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input type="password" placeholder="T3SPEND_ADMIN_TOKEN" value={token} onChange={(e) => setToken(e.target.value)} style={{ flex: "1 1 240px" }} data-testid="admin-token" />
          <button className="dbtn" onClick={load} disabled={!token} data-testid="traction-load">Load</button>
          <button className="mghost" onClick={() => download("csv")} disabled={!data}>CSV</button>
          <button className="mghost" onClick={() => download("json")} disabled={!data}>JSON</button>
        </div>
        {err && <p className="err">{err}</p>}
      </div>
      {data && (
        <>
          <div className="panel" data-testid="traction-summary">
            <h2>Summary</h2>
            <table style={{ width: "100%", fontSize: 13 }}>
              <tbody>
                {Object.entries(data.summary).map(([k, v]) => (
                  <tr key={k}>
                    <td style={{ color: "var(--label)", padding: "4px 0" }}>{k.replace(/_/g, " ")}</td>
                    <td className="num" style={{ textAlign: "right" }}>{String(v)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="panel">
            <h2>Per owner DID</h2>
            {data.per_did.length === 0 && <p style={body}>No owners yet.</p>}
            <table style={{ width: "100%", fontSize: 12 }} className="num">
              <thead>
                <tr style={{ color: "var(--label)", textAlign: "left" }}>
                  <th>did</th><th>calls</th><th>agent</th><th>ok</th><th>denied</th><th>functions</th><th>credits</th><th>last</th>
                </tr>
              </thead>
              <tbody>
                {data.per_did.map((d) => (
                  <tr key={d.did}>
                    <td className="mono" title={d.did}>{d.did.replace("did:t3n:", "").slice(0, 10)}…</td>
                    <td>{d.calls}</td><td>{d.agent_calls}</td><td>{d.success}</td><td>{d.denied}</td>
                    <td>{Object.entries(d.functions).map(([k, v]) => `${k}:${v}`).join(" ")}</td>
                    <td>{d.funded_credits}</td>
                    <td>{d.last_ms ? new Date(d.last_ms).toLocaleDateString() : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </main>
  );
}
