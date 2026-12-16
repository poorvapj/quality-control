import React, { useState } from "react";
import DprForm from "../../components/DprForm";
import Toast from "../../components/Toast";
import NavIcon from "../../components/NavIcon";

/** Standalone, no-login page. Reachable at /dpr/new — no sidebar, no header,
 *  no account/session concept at all. Reuses the app's own .card/page-icon
 *  styling (same look as the in-app "New Daily Progress Report" panel)
 *  instead of the sign-in screen's narrow .login-card. */
export default function PublicDprPage() {
  const [doneId, setDoneId] = useState<string | null>(null);

  return (
    <div style={{ minHeight: "100vh", overflowY: "auto", padding: "40px 20px", background: "var(--bg-page)" }}>
      <div className="card card-pad" style={{ width: "min(820px, calc(100vw - 32px))", margin: "0 auto" }}>
        <div className="page-header-left" style={{ display: "flex", gap: 12, alignItems: "flex-start", marginBottom: 20 }}>
          <div className="page-icon"><NavIcon name="dpr" size={20} /></div>
          <div>
            <div className="page-title">Daily Progress Report</div>
            <div className="page-desc">Neoteric Group — fill in today's site details, then check off what work happened.</div>
          </div>
        </div>
        {doneId ? (
          <div style={{ marginTop: 20, textAlign: "center" }}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>✅ Submitted</div>
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>Your daily progress report has been recorded. You can close this page.</div>
          </div>
        ) : (
          <DprForm isPublic onDone={setDoneId} />
        )}
      </div>
      <Toast />
    </div>
  );
}
