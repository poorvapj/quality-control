import React, { useEffect, useMemo, useState } from "react";
import { useApp } from "../context/AppContext";
import { coll, myProjects } from "../shared/rules";
import NavIcon from "../components/NavIcon";
import SearchDropdown from "../components/SearchDropdown";
import MobileFilterBar from "../components/MobileFilterBar";
import Card from "../ui/tw/Card";
import Table, { TableRow, TableCell } from "../ui/tw/Table";
import { downloadMisReportPdf } from "../components/MisReportPdfDocument";
import { APPROVAL_COLLS, effectiveApproval } from "../shared/approval";
import type { Assignment, Snag, User, QualityInspection, BoardData, SlaQueueKey } from "../types";

const APPROVAL_QUEUE_KEY: Record<typeof APPROVAL_COLLS[number], SlaQueueKey> = {
  qualityInspections: "qualityInspectionApproval",
  materialMeasurements: "materialMeasurementApproval",
  workMeasurements: "workMeasurementApproval"
};
const DEFAULT_APPROVAL_SLA_HOURS = 48;

function startOfWeek(d: Date): Date {
  const x = new Date(d);
  const day = (x.getDay() + 6) % 7; // Monday = 0
  x.setHours(0, 0, 0, 0);
  x.setDate(x.getDate() - day);
  return x;
}
function startOfMonth(d: Date): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), 1);
  x.setHours(0, 0, 0, 0);
  return x;
}
function fmtDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function fmtDuration(ms: number): string {
  if (ms <= 0) return "—";
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "<1m";
  const d = Math.floor(mins / (60 * 24));
  const h = Math.floor((mins % (60 * 24)) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

type PeriodMode = "weekly" | "monthly" | "custom";

interface Bucket { label: string; fromTs: number; toTs: number; }

/** Builds N trailing period buckets ending at `today`, most recent first. */
function buildBuckets(mode: "weekly" | "monthly", count: number, today: Date): Bucket[] {
  const buckets: Bucket[] = [];
  if (mode === "weekly") {
    let anchor = startOfWeek(today);
    for (let i = 0; i < count; i++) {
      const from = new Date(anchor);
      const to = new Date(anchor);
      to.setDate(to.getDate() + 6);
      to.setHours(23, 59, 59, 999);
      buckets.push({ label: `Wk of ${fmtDate(from)}`, fromTs: from.getTime(), toTs: Math.min(to.getTime(), today.getTime() + 24 * 60 * 60 * 1000 - 1) });
      anchor = new Date(anchor);
      anchor.setDate(anchor.getDate() - 7);
    }
  } else {
    let anchor = startOfMonth(today);
    for (let i = 0; i < count; i++) {
      const from = new Date(anchor);
      const to = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
      to.setHours(23, 59, 59, 999);
      buckets.push({ label: from.toLocaleString("en-IN", { month: "short", year: "numeric" }), fromTs: from.getTime(), toTs: Math.min(to.getTime(), today.getTime() + 24 * 60 * 60 * 1000 - 1) });
      anchor = new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1);
    }
  }
  return buckets.reverse(); // oldest -> newest, left to right
}

interface UserStats {
  user: User; teamName: string;
  planned: number; done: number; notDone: number; notDonePct: number;
  doneOnTime: number; doneOnTimePct: number;
  doneNotOnTime: number; doneNotOnTimePct: number;
  slaBreached: number; avgDelayMs: number; avgTatMs: number; ratePct: number;
}

/** Per-user "planned vs actual" for one user over one [fromTs,toTs] window —
 *  "Planned" = assignments + snags whose due date falls inside the window,
 *  the same items every other overdue/SLA computation in the app reads.
 *
 *  A Quality inspector has no assignments/snags assigned TO them though —
 *  their own pending work is their Fail/Rework inspections still awaiting a
 *  passing re-inspection, due by the corrective action's own target date.
 *  Each is counted once against its ORIGINAL inspection (a later re-fail on
 *  the same item doesn't add a second planned entry) and is "done" the
 *  moment any later record re-inspects it with a Pass.
 *
 *  A team leader has no assignments/snags/inspections of their own either —
 *  their pending work is every QI/material/work-measurement record waiting
 *  on THEIR approval decision, due by that queue's own SLA Timeline hours
 *  (Masters ▸ SLA Timeline), same source RoleDashboard/DriDashboard read for
 *  "overdue". Already-decided records count as "done" at their decidedAt. */
function computeUserStats(
  u: User, teamName: string, assignments: Assignment[], snags: Snag[], qiRecords: QualityInspection[],
  data: BoardData | null, slaHoursByQueue: Record<SlaQueueKey, number>,
  projectIds: string[], fromTs: number, toTs: number, now: number
): UserStats {
  const allAssignments = assignments.filter((a) => a.assignedTo === u.id && projectIds.includes(a.projectId) && a.dueAt && a.dueAt >= fromTs && a.dueAt <= toTs);
  const allSnags = snags.filter((s) => s.assignedTo === u.id && projectIds.includes(s.projectId) && s.dueAt && s.dueAt >= fromTs && s.dueAt <= toTs);
  const myFails = qiRecords.filter((r) => r.inspectorUserId === u.id && projectIds.includes(r.projectId) && r.result !== "Pass");
  const reinspectItems = myFails
    .map((r) => {
      const dueAt = r.correctiveAction?.targetDate ? new Date(r.correctiveAction.targetDate).getTime() : r.createdAt;
      const passRecheck = qiRecords.find((x) => x.reInspectionOf === r.id && x.result === "Pass");
      return { dueAt, assignedAt: r.createdAt, doneAt: passRecheck ? passRecheck.createdAt : null };
    })
    .filter((x) => x.dueAt && x.dueAt >= fromTs && x.dueAt <= toTs);

  const approvalItems: { dueAt: number; assignedAt: number; doneAt: number | null }[] = [];
  for (const c of APPROVAL_COLLS) {
    for (const r of coll(data, c) as any[]) {
      if (!projectIds.includes(r.projectId)) continue;
      const a = effectiveApproval(data, r);
      if (!a || a.approverUserId !== u.id) continue;
      const slaHours = slaHoursByQueue[APPROVAL_QUEUE_KEY[c]] ?? DEFAULT_APPROVAL_SLA_HOURS;
      const dueAt = r.createdAt + slaHours * 60 * 60 * 1000;
      if (dueAt < fromTs || dueAt > toTs) continue;
      approvalItems.push({ dueAt, assignedAt: r.createdAt, doneAt: a.status !== "pending" ? (a.decidedAt || null) : null });
    }
  }

  const planned = [
    ...allAssignments.map((a) => ({ dueAt: a.dueAt as number, assignedAt: a.assignedAt, doneAt: a.status === "Done" ? a.doneAt : null })),
    ...allSnags.map((s) => ({ dueAt: s.dueAt as number, assignedAt: s.raisedAt, doneAt: s.status === "Closed" ? (s.closedAt || s.resolvedAt) : null })),
    ...reinspectItems,
    ...approvalItems
  ];

  const done = planned.filter((x) => x.doneAt);
  const notDone = planned.filter((x) => !x.doneAt);
  const doneOnTime = done.filter((x) => (x.doneAt as number) <= x.dueAt);
  const doneNotOnTime = done.filter((x) => (x.doneAt as number) > x.dueAt);
  const slaBreached = notDone.filter((x) => x.dueAt < now);

  const avgDelayMs = slaBreached.length ? slaBreached.reduce((sum, x) => sum + (now - x.dueAt), 0) / slaBreached.length : 0;
  const tatSamples = done.filter((x) => x.assignedAt);
  const avgTatMs = tatSamples.length ? tatSamples.reduce((sum, x) => sum + ((x.doneAt as number) - (x.assignedAt as number)), 0) / tatSamples.length : 0;
  const ratePct = planned.length ? Math.round(-(notDone.length / planned.length) * 1000) / 10 : 0;

  const pct = (n: number) => planned.length ? Math.round((n / planned.length) * 1000) / 10 : 0;

  return {
    user: u, teamName,
    planned: planned.length, done: done.length, notDone: notDone.length, notDonePct: pct(notDone.length),
    doneOnTime: doneOnTime.length, doneOnTimePct: pct(doneOnTime.length),
    doneNotOnTime: doneNotOnTime.length, doneNotOnTimePct: pct(doneNotOnTime.length),
    slaBreached: slaBreached.length,
    avgDelayMs, avgTatMs, ratePct
  };
}

function downloadCsv(filename: string, header: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header, ...rows].map((r) => r.map(esc).join(","));
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** Per-user "planned vs actual" MIS — one row per active user, over
 *  assignments + snags due in the selected period (default: this week).
 *  "Planned" = items due in the window; SLA breakdown and avg delay/TAT
 *  are derived straight from each item's own dueAt/doneAt-or-closedAt, the
 *  same fields every other overdue/SLA computation in the app already
 *  reads — no new tracking, nothing stored, purely a read-time rollup.
 *  Granted per-user/per-role via Permission Matrix (module "userMis"). */
export default function UserMIS() {
  const { data, currentUserId, ensureHeavy, me } = useApp();
  useEffect(() => { ensureHeavy(["qualityInspections"]); }, [ensureHeavy]);
  const projectIds = myProjects(data, currentUserId).map((p) => p.id);
  const allUsers = coll(data, "users").filter((u) => u.active !== false);
  const teams = coll(data, "teams");
  const assignments = coll(data, "assignments");
  const snags = coll(data, "snags");
  const qualityInspections = coll(data, "qualityInspections");
  const slaTimelineRows = coll(data, "slaTimelines");
  const slaHoursByQueue = useMemo(() => {
    const m: Record<string, number> = {};
    for (const r of slaTimelineRows) if (r.active !== false) m[r.queueKey] = r.hours;
    return m as Record<SlaQueueKey, number>;
  }, [slaTimelineRows]);

  const [fRole, setFRole] = useState("");
  const [q, setQ] = useState("");
  const defaultFrom = fmtDate(startOfWeek(new Date()));
  const defaultTo = fmtDate(new Date());
  const [fromDate, setFromDate] = useState(defaultFrom);
  const [toDate, setToDate] = useState(defaultTo);
  const [periodMode, setPeriodMode] = useState<PeriodMode>("custom");
  const [lastN, setLastN] = useState(6);

  const roleOptions = Array.from(new Set(allUsers.map((u) => u.role))).sort().map((r) => ({ value: r, label: r }));
  const fromTs = new Date(fromDate).getTime();
  const toTs = new Date(toDate).getTime() + 24 * 60 * 60 * 1000 - 1;
  const now = Date.now();

  const filteredUsers = allUsers
    .filter((u) => !fRole || u.role === fRole)
    .filter((u) => !q.trim() || u.name.toLowerCase().includes(q.trim().toLowerCase()));

  function teamNameOf(u: User) {
    const team = teams.find((t) => t.id === u.teamId) || teams.find((t) => t.leaderId === u.id) || null;
    return team?.name || "—";
  }

  const rows = useMemo(() => {
    return filteredUsers
      .map((u) => computeUserStats(u, teamNameOf(u), assignments, snags, qualityInspections, data, slaHoursByQueue, projectIds, fromTs, toTs, now))
      .sort((a, b) => b.planned - a.planned);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredUsers, assignments, snags, qualityInspections, data, slaHoursByQueue, projectIds, fromTs, toTs]);

  const summary = useMemo(() => {
    const planned = rows.reduce((s, r) => s + r.planned, 0);
    const done = rows.reduce((s, r) => s + r.done, 0);
    const late = rows.reduce((s, r) => s + r.doneNotOnTime + r.slaBreached, 0);
    const difference = planned - done;
    const gapPct = planned ? Math.round((difference / planned) * 1000) / 10 : 0;
    return { planned, done, late, difference, gapPct };
  }, [rows]);

  // Weekly/Monthly breakdown: only computed when the toggle is active, since
  // it re-runs the per-user stats once per bucket (N× the work of the main table).
  const buckets = useMemo(() => {
    if (periodMode === "custom") return [];
    return buildBuckets(periodMode, lastN, new Date());
  }, [periodMode, lastN]);

  const breakdown = useMemo(() => {
    if (!buckets.length) return [];
    return filteredUsers.map((u) => {
      const tn = teamNameOf(u);
      const perBucket = buckets.map((b) => computeUserStats(u, tn, assignments, snags, qualityInspections, data, slaHoursByQueue, projectIds, b.fromTs, b.toTs, now));
      return { user: u, teamName: tn, perBucket };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredUsers, buckets, assignments, snags, qualityInspections, data, slaHoursByQueue, projectIds]);

  function exportPdf() {
    const periodLabel = periodMode === "custom" ? `${fromDate} to ${toDate}` : `Last ${lastN} ${periodMode === "weekly" ? "Weeks" : "Months"}`;
    downloadMisReportPdf({
      scopeLabel: fRole ? `Role: ${fRole}` : "All roles",
      periodLabel,
      generatedAt: Date.now(),
      generatedBy: me()?.name || "—",
      kpis: summary,
      rows: rows.map((r) => ({
        name: r.user.name, role: r.user.role, team: r.teamName,
        planned: r.planned, done: r.done, notDone: r.notDone,
        doneOnTime: r.doneOnTime, doneNotOnTime: r.doneNotOnTime,
        slaBreached: r.slaBreached, ratePct: r.ratePct
      }))
    });
  }

  function exportExcel() {
    const header = ["Name", "Role", "Team", "Planned", "Done", "Not Done", "Done On Time", "Done Not On Time", "SLA Breached", "Avg Delay", "Avg TAT", "Rate %"];
    const csvRows = rows.map((r) => [
      r.user.name, r.user.role, r.teamName, r.planned, r.done, r.notDone,
      r.doneOnTime, r.doneNotOnTime, r.slaBreached, fmtDuration(r.avgDelayMs), fmtDuration(r.avgTatMs), r.ratePct
    ]);
    downloadCsv(`MIS-Report-${fromDate}-to-${toDate}.csv`, header, csvRows);
  }

  return (
    <div>
      <div className="flex items-start justify-between gap-3 mt-0.5 mb-5 flex-wrap">
        <div className="flex items-start gap-3">
          <div className="w-11 h-11 shrink-0 rounded-radius-md bg-primary-light text-primary flex items-center justify-center">
            <NavIcon name="trend" size={20} />
          </div>
          <div>
            <div className="text-xl font-semibold tracking-tight leading-tight">Users MIS</div>
            <div className="text-[12.5px] text-[var(--text-muted)] mt-1 leading-normal">
              Planned vs actual per user, for the selected period — assignments + snags due in that window.
            </div>
          </div>
        </div>
        <div className="flex gap-2">
          <button className="btn-secondary text-[12.5px]" onClick={exportExcel}>Export Excel (CSV)</button>
          <button className="btn-secondary text-[12.5px]" onClick={exportPdf}>Export PDF</button>
        </div>
      </div>

      {/* Summary KPI tiles */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-5">
        {[
          { label: "Planned", value: summary.planned },
          { label: "Work Done", value: summary.done, color: "var(--color-pass)" },
          { label: "Late / Breached", value: summary.late, color: summary.late > 0 ? "var(--color-fail)" : undefined },
          { label: "Difference", value: summary.difference },
          { label: "MIS Gap %", value: `${summary.gapPct}%`, color: summary.gapPct > 0 ? "var(--color-fail)" : "var(--color-pass)" }
        ].map((t) => (
          <Card key={t.label} className="p-3.5">
            <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1.5">{t.label}</div>
            <div className="text-[20px] font-bold tabular-nums" style={t.color ? { color: t.color } : undefined}>{t.value}</div>
          </Card>
        ))}
      </div>

      <div className="hidden md:flex gap-3.5 flex-wrap mb-5 items-end">
        <div className="max-w-[260px] grow">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Search</div>
          <input className="input" placeholder="Search by name…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="max-w-[180px]">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Role</div>
          <SearchDropdown value={fRole} onChange={setFRole} options={[{ value: "", label: "All roles" }, ...roleOptions]} neutralActive />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">From</div>
          <input type="date" className="input" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">To</div>
          <input type="date" className="input" value={toDate} onChange={(e) => setToDate(e.target.value)} />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Breakdown</div>
          <SearchDropdown
            value={periodMode}
            onChange={(v) => setPeriodMode(v as PeriodMode)}
            options={[{ value: "custom", label: "None (custom range only)" }, { value: "weekly", label: "Weekly" }, { value: "monthly", label: "Monthly" }]}
            neutralActive
          />
        </div>
        {periodMode !== "custom" && (
          <div className="max-w-[140px]">
            <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Last N {periodMode === "weekly" ? "Weeks" : "Months"}</div>
            <input type="number" min={2} max={12} className="input" value={lastN} onChange={(e) => setLastN(Math.min(12, Math.max(2, Number(e.target.value) || 6)))} />
          </div>
        )}
      </div>

      <MobileFilterBar activeCount={(fRole ? 1 : 0) + (fromDate !== defaultFrom ? 1 : 0) + (toDate !== defaultTo ? 1 : 0)} search={{ value: q, onChange: setQ, placeholder: "Search by name…" }}>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Role</div>
          <SearchDropdown value={fRole} onChange={setFRole} options={[{ value: "", label: "All roles" }, ...roleOptions]} neutralActive />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">From</div>
          <input type="date" className="input w-full" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">To</div>
          <input type="date" className="input w-full" value={toDate} onChange={(e) => setToDate(e.target.value)} />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Breakdown</div>
          <SearchDropdown
            value={periodMode}
            onChange={(v) => setPeriodMode(v as PeriodMode)}
            options={[{ value: "custom", label: "None" }, { value: "weekly", label: "Weekly" }, { value: "monthly", label: "Monthly" }]}
            neutralActive
          />
        </div>
      </MobileFilterBar>

      <Card padded={false} className="p-3 md:p-[18px] mb-5">
        {/* phones: one card per person instead of a wide table squeezed sideways */}
        <div className="md:hidden flex flex-col gap-2.5 max-h-[600px] overflow-y-auto">
          {rows.map((r) => (
            <div key={r.user.id} className="border border-[var(--border)] rounded-radius-md p-3.5 bg-[var(--bg-card)]">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[14px] font-bold leading-snug">{r.user.name}</div>
                  <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5">{r.user.role} · {r.teamName}</div>
                </div>
                <span className={"text-[11.5px] font-bold whitespace-nowrap" + (r.ratePct < 0 ? " text-[var(--color-fail)]" : " text-[var(--color-pass)]")}>{r.ratePct > 0 ? "+" : ""}{r.ratePct}%</span>
              </div>
              <div className="mt-2.5 grid grid-cols-3 gap-x-3 gap-y-1.5 text-[12px]">
                <div><span className="text-[var(--text-muted)]">Planned: </span><span className="font-semibold tabular-nums">{r.planned}</span></div>
                <div><span className="text-[var(--text-muted)]">Done: </span><span className="font-semibold tabular-nums">{r.done}</span></div>
                <div><span className="text-[var(--text-muted)]">Not done: </span><span className={"font-semibold tabular-nums" + (r.notDone > 0 ? " text-[var(--color-fail)]" : "")}>{r.notDone} ({r.notDonePct}%)</span></div>
                <div><span className="text-[var(--text-muted)]">On time: </span><span className="font-semibold tabular-nums">{r.doneOnTime} ({r.doneOnTimePct}%)</span></div>
                <div><span className="text-[var(--text-muted)]">Late: </span><span className="font-semibold tabular-nums">{r.doneNotOnTime} ({r.doneNotOnTimePct}%)</span></div>
                <div><span className="text-[var(--text-muted)]">SLA breach: </span><span className={"font-semibold tabular-nums" + (r.slaBreached > 0 ? " text-[var(--color-fail)]" : "")}>{r.slaBreached}</span></div>
                <div><span className="text-[var(--text-muted)]">Avg delay: </span><span className="font-semibold tabular-nums">{fmtDuration(r.avgDelayMs)}</span></div>
                <div><span className="text-[var(--text-muted)]">Avg TAT: </span><span className="font-semibold tabular-nums">{fmtDuration(r.avgTatMs)}</span></div>
              </div>
            </div>
          ))}
        </div>

        <div className="hidden md:block">
          <Table
            columns={["Name", "Role", "Team", "Planned", "Done", "Not Done", "Done On Time", "Done Not On Time", "SLA Breached", "Avg Delay", "Avg TAT", "Rate %"]}
            colWidths={["150px", "110px", "140px", "80px", "80px", "100px", "120px", "130px", "100px", "100px", "90px", "80px"]}
            maxHeight="600px"
          >
            {rows.map((r) => (
              <TableRow key={r.user.id}>
                <TableCell strong className="whitespace-nowrap">{r.user.name}</TableCell>
                <TableCell muted className="whitespace-nowrap">{r.user.role}</TableCell>
                <TableCell muted className="whitespace-nowrap">{r.teamName}</TableCell>
                <TableCell>{r.planned}</TableCell>
                <TableCell>{r.done}</TableCell>
                <TableCell className={r.notDone > 0 ? "text-[var(--color-fail)] font-bold" : ""}>{r.notDone > 0 ? `${r.notDone} (${r.notDonePct}%)` : "—"}</TableCell>
                <TableCell>{r.doneOnTime > 0 ? `${r.doneOnTime} (${r.doneOnTimePct}%)` : "—"}</TableCell>
                <TableCell>{r.doneNotOnTime > 0 ? `${r.doneNotOnTime} (${r.doneNotOnTimePct}%)` : "—"}</TableCell>
                <TableCell className={r.slaBreached > 0 ? "text-[var(--color-fail)] font-bold" : ""}>{r.slaBreached || "—"}</TableCell>
                <TableCell>{fmtDuration(r.avgDelayMs)}</TableCell>
                <TableCell>{fmtDuration(r.avgTatMs)}</TableCell>
                <TableCell className={r.ratePct < 0 ? "text-[var(--color-fail)] font-bold" : r.ratePct > 0 ? "text-[var(--color-pass)] font-bold" : ""}>{r.ratePct > 0 ? "+" : ""}{r.ratePct}%</TableCell>
              </TableRow>
            ))}
          </Table>
        </div>
      </Card>

      {periodMode !== "custom" && (
        <Card padded={false} className="p-3 md:p-[18px]">
          <div className="text-[13px] font-bold mb-3">
            {periodMode === "weekly" ? "Weekly" : "Monthly"} Breakdown — On-Time vs Late/Breached (by User)
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[12px] border-collapse">
              <thead>
                <tr>
                  <th className="text-left p-2 sticky left-0 bg-[var(--bg-card)] whitespace-nowrap">User</th>
                  {buckets.map((b) => (
                    <th key={b.label} className="text-center p-2 whitespace-nowrap text-[var(--text-muted)] font-bold">{b.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {breakdown.map((row) => (
                  <tr key={row.user.id} className="border-t border-[var(--border)]">
                    <td className="p-2 font-semibold whitespace-nowrap sticky left-0 bg-[var(--bg-card)]">{row.user.name}</td>
                    {row.perBucket.map((bs, i) => (
                      <td key={i} className="p-2 text-center whitespace-nowrap">
                        {bs.planned === 0 ? (
                          <span className="text-[var(--text-muted)]">—</span>
                        ) : (
                          <>
                            <span className="text-[var(--color-pass)] font-semibold">{bs.doneOnTime}</span>
                            {" / "}
                            <span className={(bs.doneNotOnTime + bs.slaBreached) > 0 ? "text-[var(--color-fail)] font-semibold" : ""}>{bs.doneNotOnTime + bs.slaBreached}</span>
                          </>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
