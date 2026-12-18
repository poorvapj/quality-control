import React, { useEffect, useMemo, useRef, useState } from "react";
import { type DateRange, DATE_RANGES, dateRangeBounds } from "../shared/dateRange";
import CalendarRangePicker from "../components/CalendarRangePicker";
import { useApp, authHeaders } from "../context/AppContext";
import { API_BASE } from "../services/config";
import { coll, myProjects, projectFloors, floorUnits, byId } from "../shared/rules";
import { nextId, makeTempId, displayId } from "../shared/helpers";
import { buildEventOp } from "../shared/eventLog";
import { thumbUrl } from "../shared/photoThumb";
import { viewPhoto } from "../shared/photoViewer";
import { hasModuleGrant } from "../shared/permissionMatrix";
import NavIcon from "../components/NavIcon";
import SearchDropdown from "../components/SearchDropdown";
import MobileFilterBar from "../components/MobileFilterBar";
import { approvalFor, effectiveApproval } from "../shared/approval";
import { ApprovalBadge, ApprovalActions, ApprovalReviewPanel, OverdueBadge } from "../components/ApprovalControls";
import PhotoGroupUploader from "../components/PhotoGroupUploader";
import { uploadDataUrl } from "../shared/uploadPhoto";
import SidePanel from "../components/SidePanel";
import StatTile from "../components/StatTile";
import Card from "../ui/tw/Card";
import Btn from "../ui/tw/Btn";
import Badge from "../ui/tw/Badge";
import Table, { TableRow, TableCell, LoadingEmpty, InlineSpinner } from "../ui/tw/Table";
import type { Op, Photo, QualityInspection as QI, QualityInspectionResult, Severity, Snag, TabKey } from "../types";

interface VmsWorkItem { itemId: string; itemType: "scopeItem" | "subItem"; parentItemId: string | null; description: string; unit: string }
interface VmsWorkOrderEntry { workOrderNo: string; items: VmsWorkItem[] }
interface VmsProjectEntry { projectCode: string; projectName: string; workOrders: VmsWorkOrderEntry[] }
type WorkItemsResponse = { available: false; reason: string } | { available: true; projects: VmsProjectEntry[] };

import { useChecklistDefs, CHECKLIST_STATUSES as _CHECKLIST_STATUSES } from "../shared/checklistDefs";

const RESULTS: QualityInspectionResult[] = ["Pass", "Fail", "Rework Required"];
const SEVERITIES: Severity[] = ["Critical", "Major", "Minor"];
export const CHECKLIST_STATUSES = _CHECKLIST_STATUSES;
const todayStr = () => new Date().toISOString().slice(0, 10);

// The checklist structure itself (Work Types / Phases / items) used to be
// hardcoded here — it now lives in Masters ▸ Checklist Groups/Phases/Items
// and is built by useChecklistDefs() (frontend/src/shared/checklistDefs.ts),
// called inside the component below, so QC_CHECKLISTS/WORK_TYPES/scopeOf/etc.
// are no longer module-level constants.
type ChecklistStatus = (typeof CHECKLIST_STATUSES)[number];

// Column/Slab option lists now come from Masters ▸ Column Master / Slab
// Master (coll(data, "columnMaster"/"slabMaster")) instead of a fixed
// Column 1-60 / Slab 1-10 — see activeNames() below.
const activeNames = (rows: { name: string; seq?: number; active?: boolean; projectId?: string }[], projectId: string) =>
  rows.filter((r) => r.active !== false && r.projectId === projectId).sort((a, b) => (a.seq || 0) - (b.seq || 0)).map((r) => r.name);

// Waterproofing is checked by wet area WITHIN the flat, not the whole flat —
// kitchen/bathrooms/balconies. Fixed common areas plus a custom option,
// same pattern as Select Slabs above, for a flat with an extra wet area
// (utility, dry balcony, etc.) not in this default list.
const AREA_OPTIONS = ["Kitchen", "Bathroom 1", "Bathroom 2", "Bathroom 3", "Balcony 1", "Balcony 2"];

// A slab is sometimes cast/inspected in sections. The chosen part(s) are
// folded into the saved slab label itself (e.g. "Slab 3 — Part A & Part B")
// so every existing place that just renders `slabs.join(", ")` (Execution,
// ApprovalControls, PDF export, Slack, VMS sync) shows it correctly with no
// changes there — no new top-level field needed.
const SLAB_PARTS = ["Part A", "Part B", "Part C"];
function encodeSlabLabel(name: string, parts: string[]): string {
  return parts.length ? `${name} — ${parts.join(" & ")}` : name;
}
function decodeSlabLabel(label: string): { name: string; parts: string[] } {
  const m = label.match(/^(.*) — ((?:Part [ABC])(?: & Part [ABC])*)$/);
  if (!m) return { name: label, parts: [] };
  return { name: m[1], parts: m[2].split(" & ") };
}

// A sentinel, non-real Stage id used ONLY to tag snags that originated from
// a Work Quality Inspection failure — never a real progression Stage
// record, so it never appears in / affects floor-release or gate
// sequencing (those only match a snag's stageId against real predecessor
// stage ids in the chain; an unknown id like this one simply never
// matches, same as if stageId were blank). Chosen so these snags are still
// fully visible everywhere a generic Snag is shown (Snags.tsx, My Work,
// DRI dashboard) via the existing refLabel() fallback-to-raw-id behavior.
const QC_INSPECTION_STAGE_ID = "STG-QC-INSPECTION";

export default function QualityInspection() {
  const { data, currentUserId, myRole, apply, toast, me, reInspectQualityId, setReInspectQualityId, setActiveTab, ensureHeavy, isHeavyLoaded } = useApp();
  useEffect(() => { ensureHeavy(["qualityInspections"]); }, [ensureHeavy]);
  // PROTOTYPE (qi-pagination-poc branch): while ensureHeavy()'s own full
  // fetch is still in flight, paint the table with real records matching
  // whatever the filter bar is currently showing (see the dateBounds-driven
  // effect below) instead of a blank/spinner-only screen — these are full
  // documents (not trimmed), so every row action still works normally.
  // Thrown away the moment the real full load lands (isHeavyLoaded flips
  // true below), never a second source of truth.
  const [previewInspections, setPreviewInspections] = useState<QI[] | null>(null);
  const { PHASE_GROUPS, PHASE_LOOKUP, QC_CHECKLISTS, WORK_TYPES, scopeOf, isFlatWise, requiresAreas, MULTI_FLOOR_WORK_TYPES, UNIT_FINAL_STAGES, LEGACY_PHASE_EQUIVALENT, phaseWorkType } = useChecklistDefs();
  const isAdmin = currentUserId === "U-ADMIN";
  const canCreate = isAdmin || hasModuleGrant(data, currentUserId, "qualityInspection", "create");
  const allProjects = myProjects(data, currentUserId);
  const allowedProjectCodes = new Set(allProjects.map((p) => p.code));
  const users = coll(data, "users");
  const snags = coll(data, "snags");
  // Same "is this DRI responsible for this project" check DriDashboard's own
  // Acknowledge section uses — lets the DRI acknowledge/disagree right here
  // instead of having to switch to Dashboard to find the same Fail record.
  const canAckAsDri = isAdmin || myRole() === "DRI";
  // myProjects() falls back to EVERY project when a DRI has no projectIds
  // set at all (the right default for a plain project picker) — but that
  // fallback must never mean "responsible for every project's Fails" here.
  // A DRI with no projectIds scoped is responsible for NONE by this check
  // (same rule DriDashboard's own needsAck already applies); only Admin
  // genuinely gets all of them.
  const myDriProjectIds = new Set(isAdmin || me()?.projectIds?.length ? allProjects.map((p) => p.id) : []);
  const [ackBusyId, setAckBusyId] = useState<string | null>(null);
  async function acknowledgeFail(insp: QI) {
    setAckBusyId(insp.id);
    const synced = await apply([{ op: "upsert", coll: "qualityInspections", rec: { id: insp.id, driAcknowledged: true } } as any]);
    setAckBusyId(null);
    toast(synced ? "Acknowledged" : "Saved on this device — will finish submitting once you're back online");
  }
  async function disagreeFail(insp: QI) {
    const remarks = window.prompt("Add a remark explaining why you disagree:");
    if (!remarks || !remarks.trim()) return;
    setAckBusyId(insp.id);
    const synced = await apply([{ op: "upsert", coll: "qualityInspections", rec: { id: insp.id, driDisputed: true, driAcknowledgedRemarks: remarks.trim() } } as any]);
    setAckBusyId(null);
    toast(synced ? "Marked as disputed" : "Saved on this device — will finish submitting once you're back online");
  }

  const [workItems, setWorkItems] = useState<WorkItemsResponse | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(API_BASE + "/api/vms-work-items", { headers: authHeaders() })
      .then((r) => r.json())
      .then((j) => { if (!cancelled) setWorkItems(j); })
      .catch(() => { if (!cancelled) setWorkItems({ available: false, reason: "Failed to load" }); });
    return () => { cancelled = true; };
  }, []);

  // PROTOTYPE (qi-pagination-poc): rows only — KPI stat tiles below stay
  // gated on isHeavyLoaded exactly as before (a count over the preview's 150
  // most recent records would be wrong), so they keep their own spinner
  // until the real, complete fetch lands.
  const inspectionSource = isHeavyLoaded(["qualityInspections"]) ? coll(data, "qualityInspections") : (previewInspections || []);
  const inspections = inspectionSource.filter((i) => allowedProjectCodes.has(i.projectCode));

  // Admin only (the server enforces it too): permanently removes a wrongly
  // entered / test inspection together with the one snag it raised.
  async function deleteInspection(insp: QI) {
    if (!isAdmin) return;
    if (coll(data, "qualityInspections").some((i) => i.reInspectionOf === insp.id)) {
      toast("Can't delete — a re-inspection was recorded against it. Delete that first.");
      return;
    }
    const snag = insp.linkedSnagId ? byId(coll(data, "snags"), insp.linkedSnagId) : null;
    const what = `${insp.projectCode} · ${insp.floorName}${insp.unitName ? " / " + insp.unitName : ""}${insp.workType ? " · " + insp.workType : ""} · ${insp.result} · ${insp.inspectionDate}`;
    if (!window.confirm(`Permanently delete this inspection${snag ? " and the snag it raised" : ""}?

${what}

This cannot be undone.`)) return;
    const ops: Op[] = [
      { op: "delete", coll: "qualityInspections", id: insp.id },
      ...(snag ? [{ op: "delete" as const, coll: "snags" as const, id: snag.id }] : []),
      buildEventOp(currentUserId, "QUALITY_INSPECTION_DELETE", insp.id, "", `Deleted inspection · ${what}`)
    ];
    const synced = await apply(ops);
    if (synced) toast("Inspection deleted");
  }

  // Pieces shared by the desktop table row and the mobile card, so the two
  // layouts always show the same thing.
  // Execution has done the corrective work and added a photo, but hasn't
  // closed the snag itself (only a DRI/Admin can) — this is the moment
  // Quality's own re-inspection is actually the next step, so it gets its
  // own distinct badge/color rather than just reading as "still Open".
  const awaitingReInspection = (snag: Snag | null) => !!snag && snag.status !== "Closed" && !!snag.resolvedAt;
  const snagSummary = (insp: QI, snag: Snag | null, overdue: boolean) =>
    !snag ? <span className="text-[var(--text-sub)]">—</span> : (
      <div>
        <Badge color={snag.status === "Closed" ? "green" : awaitingReInspection(snag) ? "blue" : overdue ? "red" : "amber"}>
          <span className="whitespace-nowrap">
            {snag.status === "Closed" ? "Resolved" : awaitingReInspection(snag) ? "Ready for re-inspection" : overdue ? "Overdue" : snag.status}
          </span>
        </Badge>
        <div className="text-[10.5px] text-[var(--text-muted)] mt-1">
          {insp.correctiveAction?.assignedToName} · due {insp.correctiveAction?.targetDate}
        </div>
      </div>
    );
  const rowActions = (insp: QI, snag: Snag | null, row: boolean) => (
    <div className={row ? "flex flex-col gap-1.5 items-start" : "flex flex-wrap gap-1.5"} onClick={(e) => e.stopPropagation()}>
      <Btn label="History" color="secondary" size="sm" onClick={() => setHistoryFloor({ floorId: insp.floorId, floorLabel: insp.floorName })} />
      {canCreate && !!insp.linkedSnagId && insp.result !== "Pass" && snag?.status !== "Closed" && (!!insp.driAcknowledged || !!insp.driDisputed || !!snag?.resolvedAt) && (
        <Btn label="Re-inspect" color="secondary" size="sm" onClick={() => { setReInspectOf(insp); setPanelOpen(true); }} />
      )}
      {/* A rejected Fail/Rework never gets a snag (that only happens on approval), so the
          usual linkedSnagId-gated Re-inspect button above never applies to it — this is
          its own redo path straight from the team leader's rejection, same destination
          as "Sent Back To Redo" on the inspector's own dashboard. */}
      {canCreate && insp.result !== "Pass" && !insp.linkedSnagId && effectiveApproval(data, insp)?.status === "rejected" && (
        <Btn label="Re-inspect" color="secondary" size="sm" onClick={() => { setReInspectOf(insp); setPanelOpen(true); }} />
      )}
      {!!insp.linkedSnagId && insp.result !== "Pass" && snag?.status !== "Closed" && !insp.driAcknowledged && !insp.driDisputed && canAckAsDri
        && (myDriProjectIds.has(insp.projectId) || insp.correctiveAction?.assignedToUserId === currentUserId) && (
        <>
          <Btn label={ackBusyId === insp.id ? "Saving…" : "Acknowledge"} size="sm" onClick={() => acknowledgeFail(insp)} disabled={ackBusyId === insp.id} />
          <Btn label="Disagree" color="secondary" size="sm" onClick={() => disagreeFail(insp)} disabled={ackBusyId === insp.id} />
        </>
      )}
      {canCreate && insp.result !== "Pass" && !insp.linkedSnagId && !insp.driAcknowledged && !insp.driDisputed && (
        effectiveApproval(data, insp)?.status === "rejected" ? (
          <span className="text-[10.5px]" style={{ color: "var(--color-fail)" }}>Rejected{insp.approval?.remark ? ` — ${insp.approval.remark}` : ""}</span>
        ) : (
          <span className="text-[10.5px] text-[var(--text-sub)]">Waiting on team leader approval</span>
        )
      )}
      {canCreate && !!insp.linkedSnagId && insp.result !== "Pass" && snag?.status !== "Closed" && !insp.driAcknowledged && !insp.driDisputed && !snag?.resolvedAt
        && !(canAckAsDri && (myDriProjectIds.has(insp.projectId) || insp.correctiveAction?.assignedToUserId === currentUserId)) && (
        <span className="text-[10.5px] text-[var(--text-sub)]">Waiting on DRI acknowledgement</span>
      )}
      {isAdmin && <Btn label="Delete" color="secondary" size="sm" onClick={() => deleteInspection(insp)} />}
    </div>
  );

  function linkedSnag(insp: QI): Snag | null {
    return insp.linkedSnagId ? byId(snags, insp.linkedSnagId) : null;
  }

  const [panelOpen, setPanelOpen] = useState(false);
  const [reInspectOf, setReInspectOf] = useState<QI | null>(null);
  const [reviewing, setReviewing] = useState<QI | null>(null); // a clicked row: just that one inspection, with Approve / Reject
  const [historyFloor, setHistoryFloor] = useState<{ floorId: string; floorLabel: string } | null>(null);

  // A dashboard's Recent Inspections row set this (then switched to this
  // tab) to jump straight into Re-inspect for one exact failed record,
  // instead of making the inspector find it again in the list below.
  useEffect(() => {
    if (!reInspectQualityId) return;
    const insp = inspections.find((i) => i.id === reInspectQualityId);
    if (insp) { setReInspectOf(insp); setPanelOpen(true); }
    setReInspectQualityId(null);
  }, [reInspectQualityId]);

  // --- filters for the list ------------------------------------------------
  const [fProjectId, setFProjectId] = useState("");
  const [fFloorId, setFFloorId] = useState("");
  const [fResult, setFResult] = useState("");
  const [fDri, setFDri] = useState("");
  const [fSnagStatus, setFSnagStatus] = useState(""); // "", "open", "overdue", "closed"
  const [fApproval, setFApproval] = useState(""); // "", "pending", "approved", "rejected", "none"
  const [fRange, setFRange] = useState<DateRange>("thisWeek");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [calendarOpen, setCalendarOpen] = useState(false);
  const calendarWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!calendarOpen) return;
    function onDocClick(e: MouseEvent) {
      if (calendarWrapRef.current && !calendarWrapRef.current.contains(e.target as Node)) setCalendarOpen(false);
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [calendarOpen]);
  const dateBounds = fRange === "custom"
    ? (customFrom || customTo ? { from: customFrom || "0000-01-01", to: customTo || "9999-12-31" } : null)
    : dateRangeBounds(fRange);

  // PROTOTYPE (qi-pagination-poc) — re-fetches whenever the filter bar's date
  // range changes, so the preview always matches what's actually on screen
  // (the default "This Week" view paints with just that week's handful of
  // records, not an arbitrary fixed-size slice). Only matters until the real
  // full load lands; a no-op after that (the condition below bails).
  useEffect(() => {
    if (isHeavyLoaded(["qualityInspections"])) return;
    let cancelled = false;
    const qs = dateBounds ? `from=${dateBounds.from}&to=${dateBounds.to}` : "limit=150";
    fetch(API_BASE + "/api/qi-recent?" + qs, { headers: authHeaders() })
      .then((r) => r.json())
      .then((j) => { if (!cancelled && Array.isArray(j.records)) setPreviewInspections(j.records); })
      .catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateBounds?.from, dateBounds?.to, isHeavyLoaded]);

  const fFloors = projectFloors(data, fProjectId || null);

  const filtered = useMemo(() => {
    return inspections.filter((i) => {
      if (fProjectId && i.projectId !== fProjectId) return false;
      if (fFloorId && i.floorId !== fFloorId) return false;
      if (fResult && i.result !== fResult) return false;
      if (fDri && i.correctiveAction?.assignedToUserId !== fDri) return false;
      if (dateBounds) { const d = i.inspectionDate; if (d < dateBounds.from || d > dateBounds.to) return false; }
      if (fSnagStatus) {
        const snag = linkedSnag(i);
        const overdue = !!snag && snag.status !== "Closed" && !!snag.dueAt && snag.dueAt < Date.now();
        if (fSnagStatus === "open" && (!snag || snag.status === "Closed")) return false;
        if (fSnagStatus === "overdue" && !overdue) return false;
        if (fSnagStatus === "closed" && (!snag || snag.status !== "Closed")) return false;
      }
      if (fApproval) {
        const approval = effectiveApproval(data, i);
        if (fApproval === "none" ? !!approval : approval?.status !== fApproval) return false;
      }
      return true;
    }).sort((a, b) => {
      // Execution has resolved the corrective work and is just waiting on
      // Quality to re-inspect — that's the most actionable thing on this
      // whole list, so it floats to the top ahead of plain recency.
      const aWaiting = awaitingReInspection(linkedSnag(a));
      const bWaiting = awaitingReInspection(linkedSnag(b));
      if (aWaiting !== bWaiting) return aWaiting ? -1 : 1;
      // Among pending approvals, oldest first — a newest-first list buried
      // genuinely overdue approvals (sometimes weeks old) under a pile of
      // same-day submissions, so nobody ever scrolled far enough to see one
      // flagged Overdue (same fix already applied to the Dashboard's own
      // Awaiting My Approval widget, in shared/approval.ts's pendingFor()).
      // Only reorders pending-vs-pending; everything else (approved/
      // rejected/no-approval-needed) still sorts by recency as before.
      const aPending = effectiveApproval(data, a)?.status === "pending";
      const bPending = effectiveApproval(data, b)?.status === "pending";
      if (aPending && bPending) return a.createdAt - b.createdAt;
      if (aPending !== bPending) return aPending ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspections, fProjectId, fFloorId, fResult, fDri, fSnagStatus, fApproval, dateBounds, snags, data]);

  // Off `filtered` (Project/Floor/Date/DRI/Result/Snag Status/Approval all
  // applied), not the page's full unfiltered `inspections` — so the tiles
  // track whatever's currently selected above instead of always showing the
  // global total regardless of filters.
  const filtersActive = !!(fProjectId || fFloorId || fResult || fDri || fSnagStatus || fApproval || fRange !== "all");

  const openIssues = filtered.filter((i) => { const s = linkedSnag(i); return s && s.status !== "Closed"; }).length;
  const failedCount = filtered.filter((i) => i.result === "Fail").length;
  const overdueCount = filtered.filter((i) => { const s = linkedSnag(i); return s && s.status !== "Closed" && s.dueAt && s.dueAt < Date.now(); }).length;
  const resolvedCount = filtered.filter((i) => { const s = linkedSnag(i); return s && s.status === "Closed"; }).length;

  const projectOptions = allProjects.map((p) => ({ value: p.id, label: `${p.code} — ${p.name}` }));
  const driOptions = users.filter((u) => inspections.some((i) => i.correctiveAction?.assignedToUserId === u.id)).map((u) => ({ value: u.id, label: u.name }));

  const [generating, setGenerating] = useState(false);
  async function generateReport() {
    setGenerating(true);
    try {
      const { downloadQcInspectionPdf } = await import("../components/QcInspectionPdfDocument");
      const rangeLabel = fRange === "custom"
        ? (dateBounds ? `${dateBounds.from} → ${dateBounds.to}` : "All Time")
        : DATE_RANGES.find((r) => r.key === fRange)?.label || "All Time";
      const filterLabels: string[] = [];
      if (fProjectId) filterLabels.push(`Project: ${byId(allProjects, fProjectId)?.name || fProjectId}`);
      if (fFloorId) filterLabels.push(`Floor: ${byId(fFloors, fFloorId)?.name || fFloorId}`);
      if (fResult) filterLabels.push(`Result: ${fResult}`);
      if (fDri) filterLabels.push(`DRI: ${byId(users, fDri)?.name || fDri}`);
      if (fSnagStatus) filterLabels.push(`Snag: ${fSnagStatus}`);
      if (fApproval) filterLabels.push(`Approval: ${fApproval}`);
      const total = filtered.length;
      const pass = filtered.filter((i) => i.result === "Pass").length;
      const fail = filtered.filter((i) => i.result === "Fail").length;
      const rework = filtered.filter((i) => i.result === "Rework Required").length;
      const overdue = filtered.filter((i) => { const s = linkedSnag(i); return s && s.status !== "Closed" && s.dueAt && s.dueAt < Date.now(); }).length;
      const resolved = filtered.filter((i) => { const s = linkedSnag(i); return s && s.status === "Closed"; }).length;
      await downloadQcInspectionPdf({
        scopeLabel: filterLabels.length ? filterLabels.join(" · ") : "All projects",
        periodLabel: rangeLabel,
        generatedAt: Date.now(),
        generatedBy: me()?.name || "—",
        kpis: { total, pass, fail, rework, passRate: total ? Math.round((pass / total) * 100) : 0, overdue, resolved },
        rows: filtered.map((i) => {
          const snag = linkedSnag(i);
          const overdueRow = !!snag && snag.status !== "Closed" && !!snag.dueAt && snag.dueAt < Date.now();
          const approval = effectiveApproval(data, i);
          return {
            date: i.inspectionDate,
            projectName: i.projectName || i.projectCode,
            floor: i.floorName + (i.unitName ? ` / ${i.unitName}` : ""),
            workType: i.workType || "—",
            result: i.result,
            inspector: i.inspectorName,
            snagStatus: !snag ? "—" : snag.status === "Closed" ? "Resolved" : overdueRow ? "Overdue" : snag.status,
            approvalStatus: !approval ? "—" : approval.status === "approved" ? "Approved" : approval.status === "rejected" ? "Rejected" : "Pending"
          };
        })
      });
    } finally {
      setGenerating(false);
    }
  }

  return (
    <div>
      <div className="flex items-start justify-between gap-4 flex-wrap mt-0.5 mb-5">
        <div className="flex gap-3 items-start min-w-0">
          <div className="w-11 h-11 shrink-0 rounded-radius-md bg-primary-light text-primary flex items-center justify-center">
            <NavIcon name="eye" size={20} />
          </div>
          <div>
            <div className="text-xl font-semibold tracking-tight leading-tight">Work Quality Inspection</div>
            <div className="text-[12.5px] text-[var(--text-muted)] mt-1 leading-normal">
              Floor-wise Pass/Fail/Rework inspections. A Fail/Rework automatically raises a Snag against the responsible DRI, reusing the existing Snag/DRI workflow.
            </div>
          </div>
        </div>
        {canCreate && (
          <div className="hidden md:block">
            <Btn label="＋ New Inspection" color="primary" onClick={() => { setReInspectOf(null); setPanelOpen(true); }} />
          </div>
        )}
      </div>

      {/* Desktop/tablet: every filter shown inline, as before. Narrower than
          md: collapsed into MobileFilterBar below instead — see its own
          doc comment for why (same filter state/handlers either way, just
          rendered in a different place). */}
      <div className="hidden md:flex gap-3.5 flex-wrap items-end mb-5">
        <div className="max-w-[180px]" style={{ position: "relative" }} ref={calendarWrapRef}>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Date Range</div>
          <SearchDropdown
            icon="calendar"
            searchable={false}
            scrollable={false}
            value={fRange}
            onChange={(v) => { setFRange(v as DateRange); if (v === "custom") setCalendarOpen(true); }}
            options={DATE_RANGES.map((r) => ({ value: r.key, label: r.label }))}
            neutralActive
          />
          {fRange === "custom" && customFrom && customTo && (
            <div className="text-[11px] text-[var(--text-muted)] mt-1">{customFrom} → {customTo}</div>
          )}
          {fRange === "custom" && calendarOpen && (
            <CalendarRangePicker
              from={customFrom}
              to={customTo}
              onCancel={() => setCalendarOpen(false)}
              onApply={(from, to) => { setCustomFrom(from); setCustomTo(to); setCalendarOpen(false); }}
            />
          )}
        </div>
        <div className="max-w-[220px]">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Project</div>
          <SearchDropdown value={fProjectId} onChange={(v) => { setFProjectId(v); setFFloorId(""); }} options={[{ value: "", label: "All projects" }, ...projectOptions]} neutralActive />
        </div>
        <div className="max-w-[180px]">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Floor</div>
          <SearchDropdown value={fFloorId} onChange={setFFloorId} options={[{ value: "", label: "All floors" }, ...fFloors.map((f) => ({ value: f.id, label: f.name }))]} neutralActive />
        </div>
        <div className="max-w-[170px]">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Result</div>
          <SearchDropdown value={fResult} onChange={setFResult} options={[{ value: "", label: "All results" }, ...RESULTS.map((r) => ({ value: r, label: r }))]} neutralActive />
        </div>
        <div className="max-w-[170px]">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">DRI</div>
          <SearchDropdown value={fDri} onChange={setFDri} options={[{ value: "", label: "All" }, ...driOptions]} neutralActive />
        </div>
        <div className="max-w-[180px]">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Snag Status</div>
          <SearchDropdown value={fSnagStatus} onChange={setFSnagStatus} options={[
            { value: "", label: "All" }, { value: "open", label: "Open" }, { value: "overdue", label: "Overdue" }, { value: "closed", label: "Closed" }
          ]} neutralActive />
        </div>
        <div className="max-w-[170px]">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Approval</div>
          <SearchDropdown value={fApproval} onChange={setFApproval} options={[
            { value: "", label: "All" }, { value: "none", label: "Not needed" }, { value: "pending", label: "Pending" },
            { value: "approved", label: "Approved" }, { value: "rejected", label: "Rejected" }
          ]} neutralActive />
        </div>
        <Btn label={generating ? "Generating…" : "Generate Report"} color="secondary" icon="download" onClick={generateReport} disabled={generating} />
        <Btn label="Fail Register" color="secondary" icon="bug" onClick={() => setActiveTab("qualityFails" as TabKey)} />
        {filtersActive && (
          <Btn
            label="Clear filters"
            color="secondary"
            onClick={() => {
              setFProjectId(""); setFFloorId(""); setFResult(""); setFDri(""); setFSnagStatus(""); setFApproval("");
              setFRange("all"); setCustomFrom(""); setCustomTo(""); setCalendarOpen(false);
            }}
          />
        )}
      </div>

      {/* Mobile: the exact same filters, same state/handlers, just inside
          MobileFilterBar's full-screen modal instead of an inline row. */}
      <MobileFilterBar
        activeCount={[fProjectId, fFloorId, fResult, fDri, fSnagStatus, fApproval, fRange !== "all" ? fRange : ""].filter(Boolean).length}
        trailing={canCreate && <Btn label="＋ New Inspection" color="primary" onClick={() => { setReInspectOf(null); setPanelOpen(true); }} />}
      >
        <div ref={calendarWrapRef}>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Date Range</div>
          <SearchDropdown
            icon="calendar"
            searchable={false}
            scrollable={false}
            value={fRange}
            onChange={(v) => { setFRange(v as DateRange); if (v === "custom") setCalendarOpen(true); }}
            options={DATE_RANGES.map((r) => ({ value: r.key, label: r.label }))}
            neutralActive
          />
          {fRange === "custom" && customFrom && customTo && (
            <div className="text-[11px] text-[var(--text-muted)] mt-1">{customFrom} → {customTo}</div>
          )}
          {fRange === "custom" && calendarOpen && (
            <CalendarRangePicker
              from={customFrom}
              to={customTo}
              onCancel={() => setCalendarOpen(false)}
              onApply={(from, to) => { setCustomFrom(from); setCustomTo(to); setCalendarOpen(false); }}
            />
          )}
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Project</div>
          <SearchDropdown value={fProjectId} onChange={(v) => { setFProjectId(v); setFFloorId(""); }} options={[{ value: "", label: "All projects" }, ...projectOptions]} neutralActive />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Floor</div>
          <SearchDropdown value={fFloorId} onChange={setFFloorId} options={[{ value: "", label: "All floors" }, ...fFloors.map((f) => ({ value: f.id, label: f.name }))]} neutralActive />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Result</div>
          <SearchDropdown value={fResult} onChange={setFResult} options={[{ value: "", label: "All results" }, ...RESULTS.map((r) => ({ value: r, label: r }))]} neutralActive />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">DRI</div>
          <SearchDropdown value={fDri} onChange={setFDri} options={[{ value: "", label: "All" }, ...driOptions]} neutralActive />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Snag Status</div>
          <SearchDropdown value={fSnagStatus} onChange={setFSnagStatus} options={[
            { value: "", label: "All" }, { value: "open", label: "Open" }, { value: "overdue", label: "Overdue" }, { value: "closed", label: "Closed" }
          ]} neutralActive />
        </div>
        <div>
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] mb-1">Approval</div>
          <SearchDropdown value={fApproval} onChange={setFApproval} options={[
            { value: "", label: "All" }, { value: "none", label: "Not needed" }, { value: "pending", label: "Pending" },
            { value: "approved", label: "Approved" }, { value: "rejected", label: "Rejected" }
          ]} neutralActive />
        </div>
        {filtersActive && (
          <Btn
            label="Clear filters"
            color="secondary"
            onClick={() => {
              setFProjectId(""); setFFloorId(""); setFResult(""); setFDri(""); setFSnagStatus(""); setFApproval("");
              setFRange("all"); setCustomFrom(""); setCustomTo(""); setCalendarOpen(false);
            }}
          />
        )}
      </MobileFilterBar>
      <div className="flex md:hidden gap-2.5 mb-5">
        <Btn label={generating ? "Generating…" : "Generate Report"} color="secondary" icon="download" onClick={generateReport} disabled={generating} />
        <Btn label="Fail Register" color="secondary" icon="bug" onClick={() => setActiveTab("qualityFails" as TabKey)} />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 mb-5">
        <StatTile
          label="Total Inspections" value={isHeavyLoaded(["qualityInspections"]) ? filtered.length : <InlineSpinner />} icon="eye"
          onClick={() => { setFResult(""); setFSnagStatus(""); }}
        />
        <StatTile
          label="Open Quality Issues" value={isHeavyLoaded(["qualityInspections"]) ? openIssues : <InlineSpinner />} icon="bug" valueClassName={openIssues > 0 ? "text-[var(--color-fail)]" : undefined}
          onClick={() => { setFResult(""); setFSnagStatus("open"); }}
        />
        <StatTile
          label="Failed Inspections" value={isHeavyLoaded(["qualityInspections"]) ? failedCount : <InlineSpinner />} icon="bug"
          onClick={() => { setFResult("Fail"); setFSnagStatus(""); }}
        />
        <StatTile
          label="Overdue Corrective Actions" value={isHeavyLoaded(["qualityInspections"]) ? overdueCount : <InlineSpinner />} icon="clock" valueClassName={overdueCount > 0 ? "text-[var(--color-fail)]" : undefined}
          onClick={() => { setFResult(""); setFSnagStatus("overdue"); }}
        />
        <StatTile
          label="Resolved Issues" value={isHeavyLoaded(["qualityInspections"]) ? resolvedCount : <InlineSpinner />} icon="award"
          onClick={() => { setFResult(""); setFSnagStatus("closed"); }}
        />
      </div>

      <Card padded={false} className="p-3 md:p-[18px]">
        {/* phones: one card per inspection instead of a table that scrolls sideways */}
        <div className="md:hidden flex flex-col gap-2.5">
          {filtered.length === 0 && (
            <div className="py-6 text-center text-[13px] text-[var(--text-muted)]">
              {!isHeavyLoaded(["qualityInspections"]) ? <LoadingEmpty label="Loading inspections…" /> : "No inspections recorded yet."}
            </div>
          )}
          {filtered.map((insp) => {
            const snag = linkedSnag(insp);
            const overdue = !!snag && snag.status !== "Closed" && !!snag.dueAt && snag.dueAt < Date.now();
            return (
              <div
                key={insp.id}
                className="border border-[var(--border)] rounded-radius-md p-3.5 bg-[var(--bg-card)]"
                onClick={() => setReviewing(insp)}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[14px] font-bold leading-snug">{insp.floorName}{insp.unitName ? ` / ${insp.unitName}` : ""}</div>
                    {insp.workType && <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5">{insp.workType}</div>}
                  </div>
                  <div className="shrink-0 flex flex-col items-end gap-1">
                    <Badge color={insp.result === "Pass" ? "green" : insp.result === "Fail" ? "red" : "amber"}>
                      <span className="whitespace-nowrap">{insp.result}</span>
                    </Badge>
                    <ApprovalBadge approval={effectiveApproval(data, insp)} />
                    {effectiveApproval(data, insp)?.status === "pending" && (
                      <OverdueBadge pendingSinceTs={insp.createdAt} queueKey="qualityInspectionApproval" />
                    )}
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-[var(--text-muted)]">
                  <span>{insp.inspectionDate}</span>
                  <span>{insp.projectCode}</span>
                  <span>by {insp.inspectorName}</span>
                </div>
                {insp.itemDescription && <div className="mt-1 text-[11.5px] text-[var(--text-muted)]">{insp.workOrderNo} · {insp.itemDescription}</div>}
                {snag && <div className="mt-2.5">{snagSummary(insp, snag, overdue)}</div>}
                <div className="mt-3">{rowActions(insp, snag, false)}</div>
                <div onClick={(e) => e.stopPropagation()}><ApprovalActions collName="qualityInspections" record={insp} /></div>
              </div>
            );
          })}
        </div>

        <div className="hidden md:block">
        <Table
          columns={["Date", "Project", "Floor", "VMS Reference", "Result", "Inspector", "Snag / Corrective Action", ""]}
          // Fixed px widths (not %) so the table keeps its natural size on a
          // narrow/mobile screen and scrolls horizontally (Table's own
          // overflow-x-auto wrapper) instead of squeezing every column down
          // to an unreadable, overlapping sliver.
          colWidths={["100px", "90px", "160px", "190px", "140px", "130px", "200px", "150px"]}
          maxHeight="560px"
          empty={!isHeavyLoaded(["qualityInspections"]) ? <LoadingEmpty label="Loading inspections…" /> : undefined}
        >
          {filtered.map((insp) => {
            const snag = linkedSnag(insp);
            const overdue = !!snag && snag.status !== "Closed" && !!snag.dueAt && snag.dueAt < Date.now();
            return (
              <TableRow key={insp.id} onClick={() => setReviewing(insp)}>
                <TableCell muted className="whitespace-nowrap">{insp.inspectionDate}</TableCell>
                <TableCell className="whitespace-nowrap">{insp.projectCode}</TableCell>
                <TableCell strong>
                  {insp.floorName}{insp.unitName ? ` / ${insp.unitName}` : ""}
                  {insp.workType && (
                    <div className="text-[10.5px] text-[var(--text-muted)] font-normal mt-0.5">
                      {insp.workType}
                      {insp.columns?.length ? ` · ${insp.columns.length} column${insp.columns.length === 1 ? "" : "s"}` : ""}
                      {insp.slabs?.length ? ` · ${insp.slabs.length} slab${insp.slabs.length === 1 ? "" : "s"}` : ""}
                      {insp.areas?.length ? ` · ${insp.areas.join(", ")}` : ""}
                    </div>
                  )}
                </TableCell>
                <TableCell muted className="truncate max-w-0" title={insp.itemDescription ? `${insp.workOrderNo} · ${insp.itemDescription}` : undefined}>{insp.itemDescription ? `${insp.workOrderNo} · ${insp.itemDescription}` : "—"}</TableCell>
                <TableCell>
                  <Badge color={insp.result === "Pass" ? "green" : insp.result === "Fail" ? "red" : "amber"}>
                    <span className="whitespace-nowrap">{insp.result}</span>
                  </Badge>
                  <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                    <ApprovalBadge approval={effectiveApproval(data, insp)} />
                    {effectiveApproval(data, insp)?.status === "pending" && (
                      <OverdueBadge pendingSinceTs={insp.createdAt} queueKey="qualityInspectionApproval" />
                    )}
                  </div>
                  <div onClick={(e) => e.stopPropagation()}><ApprovalActions collName="qualityInspections" record={insp} /></div>
                </TableCell>
                <TableCell muted className="truncate max-w-0" title={insp.inspectorName}>{insp.inspectorName}</TableCell>
                <TableCell>{snagSummary(insp, snag, overdue)}</TableCell>
                <TableCell>{rowActions(insp, snag, true)}</TableCell>
              </TableRow>
            );
          })}
        </Table>
        </div>
      </Card>

      <InspectionForm
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        reInspectOf={reInspectOf}
        workItems={workItems}
        allProjects={allProjects}
        data={data}
        users={users}
        allInspections={inspections}
        currentUserId={currentUserId}
        inspectorName={me()?.name || ""}
        apply={apply}
        toast={toast}
      />

      <ApprovalReviewPanel item={reviewing ? { coll: "qualityInspections", rec: reviewing } : null} onClose={() => setReviewing(null)} />
      <FloorHistoryPanel
        open={!!historyFloor}
        onClose={() => setHistoryFloor(null)}
        floorId={historyFloor?.floorId || ""}
        floorLabel={historyFloor?.floorLabel || ""}
        inspections={inspections}
        snags={snags}
      />
    </div>
  );
}

function FloorHistoryPanel({
  open, onClose, floorId, floorLabel, inspections, snags
}: {
  open: boolean; onClose: () => void; floorId: string; floorLabel: string;
  inspections: QI[]; snags: Snag[];
}) {
  const history = useMemo(
    () => inspections.filter((i) => i.floorId === floorId).sort((a, b) => a.createdAt - b.createdAt),
    [inspections, floorId]
  );
  return (
    <SidePanel open={open} wide icon={<NavIcon name="clock" size={18} />} title="Floor Quality History" desc={floorLabel} onClose={onClose} footer={<button className="btn btn-secondary" onClick={onClose}>Close</button>}>
      {history.length === 0 ? (
        <div className="empty">No inspections recorded for this floor yet.</div>
      ) : (
        <div className="flex flex-col gap-3">
          {history.map((insp) => {
            const snag = insp.linkedSnagId ? byId(snags, insp.linkedSnagId) : null;
            return (
              <Card key={insp.id} className="!p-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-[12.5px] font-semibold">{insp.inspectionDate}{insp.unitName ? ` · ${insp.unitName}` : ""} {insp.workType ? `· ${insp.workType}` : ""}{insp.itemDescription ? ` · ${insp.itemDescription}` : ""}</div>
                  <Badge color={insp.result === "Pass" ? "green" : insp.result === "Fail" ? "red" : "amber"}>{insp.result}</Badge>
                </div>
                {insp.reInspectionOf && <div className="text-[11px] text-[var(--text-muted)] mt-1">Re-inspection of {insp.reInspectionOf}</div>}
                {insp.contractor && <div className="text-[11px] text-[var(--text-muted)] mt-1">Contractor: {insp.contractor}</div>}
                {insp.columns && insp.columns.length > 0 && (
                  <div className="text-[11px] text-[var(--text-muted)] mt-1">Columns: {insp.columns.join(", ")}</div>
                )}
                {insp.slabs && insp.slabs.length > 0 && (
                  <div className="text-[11px] text-[var(--text-muted)] mt-1">Slabs: {insp.slabs.join(", ")}</div>
                )}
                {insp.areas && insp.areas.length > 0 && (
                  <div className="text-[11px] text-[var(--text-muted)] mt-1">Areas: {insp.areas.join(", ")}</div>
                )}
                {insp.checklistItems && insp.checklistItems.length > 0 && (
                  <div className="flex flex-col gap-1 mt-2">
                    {insp.checklistItems.map((c, idx) => (
                      <div key={idx} className="text-[11.5px] flex gap-1.5">
                        <Badge color={c.status === "OK" ? "green" : c.status === "Not OK" ? "red" : "gray"}>{c.status}</Badge>
                        <span className="flex-1">{c.text}{c.remarks ? ` — ${c.remarks}` : ""}</span>
                      </div>
                    ))}
                  </div>
                )}
                {insp.remarks && <div className="text-[12px] mt-1.5">{insp.remarks}</div>}
                {insp.photos?.length > 0 && (
                  <div className="flex gap-1.5 mt-2 flex-wrap">
                    {insp.photos.map((p, idx) => (
                      <img
                        key={idx} src={thumbUrl(p.url)} alt=""
                        onClick={() => viewPhoto(p.url, insp.photos!.map((x) => x.url))}
                        className="w-14 h-14 object-cover rounded-radius-sm border border-[var(--border)] cursor-pointer"
                      />
                    ))}
                  </div>
                )}
                {snag && (
                  <div className="text-[11px] text-[var(--text-muted)] mt-2 border-t border-[var(--border)] pt-1.5">
                    Snag {displayId(snag.id)} · {snag.status} · assigned to {insp.correctiveAction?.assignedToName} · due {insp.correctiveAction?.targetDate}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </SidePanel>
  );
}

function InspectionForm({
  open, onClose, reInspectOf, workItems, allProjects, data, users, allInspections, currentUserId, inspectorName, apply, toast
}: {
  open: boolean; onClose: () => void; reInspectOf: QI | null;
  workItems: WorkItemsResponse | null;
  allProjects: { id: string; code: string; name: string }[];
  data: any;
  users: { id: string; name: string }[];
  allInspections: QI[];
  currentUserId: string | null; inspectorName: string;
  apply: (ops: any[]) => Promise<boolean>;
  toast: (msg: string) => void;
}) {
  const { PHASE_GROUPS, PHASE_LOOKUP, QC_CHECKLISTS, WORK_TYPES, scopeOf, isFlatWise, requiresAreas, MULTI_FLOOR_WORK_TYPES, UNIT_FINAL_STAGES, LEGACY_PHASE_EQUIVALENT, phaseWorkType } = useChecklistDefs();
  const dataRef = useRef(data);
  useEffect(() => { dataRef.current = data; }, [data]);

  // A photo still mid-upload (see PhotoGroupUploader's background upload)
  // when Submit was pressed would otherwise sit forever as a raw data: URL
  // in the saved record — bloating the document, breaking Slack's image
  // block (invalid_blocks rejects the WHOLE message), and never showing a
  // real photo on reopen. Finish it here, patching the ALREADY-SAVED record
  // afterwards — same pattern as DprForm.tsx's patchPhotosInBackground.
  async function patchQiPhotosInBackground(recId: string, recPhotos: Photo[]) {
    for (const photo of recPhotos) {
      if (!photo.url.startsWith("data:")) continue;
      const uploaded = await uploadDataUrl(photo.url, "qc");
      if (uploaded.localOnly) continue;
      const latest = byId(coll(dataRef.current, "qualityInspections"), recId);
      if (!latest) continue;
      const idx = (latest.photos || []).findIndex((p: Photo) => p.url === photo.url);
      if (idx === -1) continue;
      const nextPhotos = [...latest.photos];
      nextPhotos[idx] = uploaded;
      await apply([{ op: "upsert", coll: "qualityInspections", rec: { ...latest, photos: nextPhotos } }]);
    }
  }
  const [projectId, setProjectId] = useState("");
  const [floorIds, setFloorIds] = useState<string[]>([]);
  const [unitId, setUnitId] = useState("");
  const [workOrderNo, setWorkOrderNo] = useState("");
  const [itemId, setItemId] = useState("");
  const [inspectionDate, setInspectionDate] = useState(todayStr());
  const [workType, setWorkType] = useState("");
  const [selectedColumns, setSelectedColumns] = useState<string[]>([]);
  const [selectedSlabs, setSelectedSlabs] = useState<string[]>([]);
  // A large slab is sometimes cast/inspected in sections — Part A/B/C — not
  // the whole slab at once. Keyed by plain slab name (selectedSlabs entry),
  // value is whichever of those parts this inspection covers for that slab;
  // empty/absent means the whole slab (no part picked).
  const [selectedSlabParts, setSelectedSlabParts] = useState<Record<string, string[]>>({});
  const [addingCustomSlab, setAddingCustomSlab] = useState(false);
  const [customSlabText, setCustomSlabText] = useState("");
  const [selectedAreas, setSelectedAreas] = useState<string[]>([]);
  const [addingCustomArea, setAddingCustomArea] = useState(false);
  const [customAreaText, setCustomAreaText] = useState("");
  const savedCustomAreaNames = coll(data, "customAreaNames").map((c: any) => c.name as string);
  const areaOptions = [...AREA_OPTIONS, ...savedCustomAreaNames.filter((n) => !AREA_OPTIONS.includes(n))];
  function addCustomArea(rawText: string) {
    const name = rawText.trim();
    if (!name) return;
    setSelectedAreas((prev) => (prev.includes(name) ? prev : [...prev, name]));
    setCustomAreaText(""); setAddingCustomArea(false);
    const exists = areaOptions.some((a) => a.toLowerCase() === name.toLowerCase());
    if (!exists) {
      apply([{ op: "upsert", coll: "customAreaNames", create: true, rec: { id: nextId("CARE", coll(data, "customAreaNames")), name } }]);
    }
  }
  // Column/Slab option lists live in Masters ▸ Column Master / Slab Master
  // now (editable there), instead of a fixed Column 1-60 / Slab 1-10 list —
  // "Custom…" still quick-adds a new one on the fly, straight into Slab
  // Master, so it's immediately a real, manageable master record rather
  // than a one-off local value.
  const columnOptions = activeNames(coll(data, "columnMaster"), projectId);
  const slabOptions = activeNames(coll(data, "slabMaster"), projectId);
  function addCustomSlab(rawText: string) {
    const name = rawText.trim();
    if (!name) return;
    setSelectedSlabs((prev) => (prev.includes(name) ? prev : [...prev, name]));
    setCustomSlabText(""); setAddingCustomSlab(false);
    const exists = slabOptions.some((s) => s.toLowerCase() === name.toLowerCase());
    if (!exists) {
      const slabs = coll(data, "slabMaster");
      const maxSeq = slabs.filter((s: any) => s.projectId === projectId).reduce((m, s: any) => Math.max(m, s.seq || 0), 0);
      apply([{ op: "upsert", coll: "slabMaster", create: true, rec: { id: nextId("SLB", slabs), projectId, name, seq: maxSeq + 1, active: true } }]);
    }
  }
  const [contractor, setContractor] = useState("");
  const [customContractor, setCustomContractor] = useState(false);
  const vendors = coll(data, "vendors").filter((v) => v.status !== "inactive");
  const [checklist, setChecklist] = useState<{ text: string; status: ChecklistStatus | ""; remarks: string }[]>([]);
  const [result, setResult] = useState<QualityInspectionResult>("Pass");
  const [severity, setSeverity] = useState<Severity>("Major");
  const [remarks, setRemarks] = useState("");
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [assignedToUserId, setAssignedToUserId] = useState("");
  const [targetDate, setTargetDate] = useState("");
  const [saving, setSaving] = useState(false);

  // Real work entered so far (a photo taken, a checklist point answered, or
  // remarks written) that a stray back-button tap, accidental overlay
  // click, or tab close would otherwise throw away with zero warning — the
  // most data-heavy form in the app had no protection at all against this
  // (unlike DrawingRequestDetailModal's own upload guard).
  const isDirty = photos.length > 0 || checklist.some((c) => c.status !== "") || remarks.trim().length > 0;
  useEffect(() => {
    function onBeforeUnload(e: BeforeUnloadEvent) {
      if (isDirty) { e.preventDefault(); e.returnValue = ""; }
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);
  function guardedClose() {
    if (isDirty && !window.confirm("Discard this inspection? Photos and checklist answers entered so far will be lost.")) return;
    onClose();
  }

  // Pre-fill from the unit/item being re-inspected, once, when the panel opens.
  useEffect(() => {
    if (!open) return;
    if (reInspectOf) {
      setProjectId(reInspectOf.projectId);
      setFloorIds([reInspectOf.floorId]);
      setUnitId(reInspectOf.unitId || "");
      setWorkOrderNo(reInspectOf.workOrderNo || "");
      setItemId(reInspectOf.itemId || "");
      setWorkType(reInspectOf.workType || "");
      setSelectedColumns(reInspectOf.columns || []);
      const decodedSlabs = (reInspectOf.slabs || []).map(decodeSlabLabel);
      setSelectedSlabs(decodedSlabs.map((d) => d.name));
      setSelectedSlabParts(Object.fromEntries(decodedSlabs.filter((d) => d.parts.length).map((d) => [d.name, d.parts])));
      setSelectedAreas(reInspectOf.areas || []);
      setChecklist((reInspectOf.workType && QC_CHECKLISTS[reInspectOf.workType] || []).map((text) => ({ text, status: "", remarks: "" })));
    } else {
      setProjectId(""); setFloorIds([]); setUnitId(""); setWorkOrderNo(""); setItemId("");
      setWorkType(""); setSelectedColumns([]); setSelectedSlabs([]); setSelectedSlabParts({}); setSelectedAreas([]); setChecklist([]);
    }
    setInspectionDate(todayStr());
    setContractor(""); setCustomContractor(false);
    setResult("Pass"); setSeverity("Major"); setRemarks(""); setPhotos([]);
    setAssignedToUserId(""); setTargetDate("");
    forcedFailRef.current = false;
  }, [open, reInspectOf]);

  // Picking a Work Type (re)seeds the checklist from the master list —
  // blank status/remarks, ready for the inspector to fill in. Switching
  // Work Type mid-form replaces the whole checklist (the old answers were
  // for a different checklist, not partial progress on this one).
  function onWorkTypeChange(wt: string) {
    setWorkType(wt);
    if (!isFlatWise(wt)) setUnitId(""); // floor-level checklist: no flat
    const group = PHASE_LOOKUP.get(wt)?.group.name;
    if (wt !== "Column Inspection") setSelectedColumns([]);
    if (wt !== "R.C.C. Slab Inspection") { setSelectedSlabs([]); setSelectedSlabParts({}); setAddingCustomSlab(false); setCustomSlabText(""); }
    if (group !== "Waterproofing Inspection") { setSelectedAreas([]); setAddingCustomArea(false); setCustomAreaText(""); }
    setChecklist((QC_CHECKLISTS[wt] || []).map((text) => ({ text, status: "", remarks: "" })));
  }
  // Picking a 2nd+ floor narrows the checklist to the floor-wise exterior
  // Brickwork & Plaster phases only — if the previously chosen checklist
  // doesn't belong to that list anymore, clear it so the form isn't left
  // holding a checklist that's no longer a valid option.
  useEffect(() => {
    if (floorIds.length > 1 && workType && !MULTI_FLOOR_WORK_TYPES.includes(workType)) {
      setWorkType(""); setChecklist([]); setUnitId("");
    }
  }, [floorIds.length]); // eslint-disable-line react-hooks/exhaustive-deps
  function setItemStatus(idx: number, status: ChecklistStatus) {
    setChecklist((prev) => prev.map((row, i) => (i === idx ? { ...row, status } : row)));
  }
  // Any Not OK item forces the overall Result to Fail — locked, not a
  // default the inspector can override. Un-locks automatically if every
  // Not OK item is corrected back to OK/N/A before saving. Previously only
  // the lock itself was wired up — nothing ever reverted it, so an
  // inspector who fixed every item back to OK still saw "Fail" sitting
  // there (now editable again, but not auto-corrected) and had to notice
  // and change it themselves. `forcedFailRef` tracks whether THIS lock is
  // what set Fail, so unlocking only resets it when that's true — a Fail
  // the inspector picked manually (allowed whenever nothing is Not OK) is
  // never touched.
  const anyNotOk = checklist.some((c) => c.status === "Not OK");
  const forcedFailRef = useRef(false);
  useEffect(() => {
    if (anyNotOk) { setResult("Fail"); forcedFailRef.current = true; }
    else if (forcedFailRef.current) { setResult("Pass"); forcedFailRef.current = false; }
  }, [anyNotOk]);
  function setItemRemarks(idx: number, text: string) {
    setChecklist((prev) => prev.map((row, i) => (i === idx ? { ...row, remarks: text } : row)));
  }

  const project = allProjects.find((p) => p.id === projectId) || null;
  const floors = projectFloors(data, projectId || null);
  const multiFloor = floorIds.length > 1;
  // Most of the form's gating/lookup logic only makes sense against a
  // single floor — with more than one picked there's no one flat to scope
  // to anyway, so this just becomes "".
  const floorId = floorIds.length === 1 ? floorIds[0] : "";
  const floor = byId(floors, floorId);
  const flatWise = isFlatWise(workType);
  // With several floors picked, the flat picker lists the FIRST selected
  // floor's flats — the same flat NAME is then matched on each of the other
  // selected floors when the record for that floor is saved (see save()),
  // since the same flat exists on every floor but under a different unit id
  // per floor. Outer/exterior work isn't done per numbered flat though — only
  // the shared common-area "flats" apply across floors, not real units.
  const MULTI_FLOOR_UNIT_NAMES = ["Inner Common", "Outer Plaster", "Exterior Area"];
  const unitListFloorId = floorIds[0] || "";
  // floorUnits() filters+sorts the WHOLE "units" collection (2600+ rows in
  // production, the app's biggest collection) every time it's called — this
  // used to re-run on every render of this form, including every keystroke
  // in Remarks/checklist-remarks (unrelated state, but this form only has
  // the one component to re-render), which is exactly the lag the inspector
  // felt typing. Only actually needs to redo the scan when the floor/project
  // picked (or the underlying data) changes.
  const units = useMemo(
    () => (flatWise && projectId && unitListFloorId
      ? floorUnits(data, projectId, unitListFloorId).filter((u) => !multiFloor || MULTI_FLOOR_UNIT_NAMES.includes(u.name))
      : []),
    [data, projectId, unitListFloorId, flatWise, multiFloor] // eslint-disable-line react-hooks/exhaustive-deps
  );
  const unit = byId(units, unitId);

  // Grouped once per allInspections change — not on every render — into
  // buckets keyed by "workType::target" (target = unitId, or "floor:<id>"
  // for a floor-scope stage), each pre-sorted newest-first. latestResult()/
  // floorPassed() below used to re-scan + re-sort the ENTIRE allInspections
  // array (across every project) on every single call, and both are called
  // several times on every re-render of this form — every keystroke in
  // Remarks, every checklist tap. Invisible at today's data size, but a
  // real, fairly soon lag source as inspections grow into the thousands.
  const inspectionsByWorkTypeAndTarget = useMemo(() => {
    const map = new Map<string, QI[]>();
    for (const i of allInspections) {
      const key = `${i.workType}::${i.unitId || `floor:${i.floorId}`}`;
      const arr = map.get(key);
      if (arr) arr.push(i); else map.set(key, [i]);
    }
    for (const arr of map.values()) arr.sort((a, b) => b.createdAt - a.createdAt);
    return map;
  }, [allInspections]);

  // Latest-result lookup shared by both gates below: the most recent
  // inspection logged for a given Work Type + flat (+ wet area, for
  // Waterproofing's per-area phases). Only the latest attempt counts, so a
  // phase that failed and was later re-inspected to Pass still clears it.
  function latestResult(stageWorkType: string, forUnitId: string, area?: string): QualityInspectionResult | undefined {
    const legacyWorkTypes = LEGACY_PHASE_EQUIVALENT[stageWorkType] || [];
    const target = forUnitId || `floor:${floorId}`;
    const candidates = [
      ...(inspectionsByWorkTypeAndTarget.get(`${stageWorkType}::${target}`) || []),
      ...legacyWorkTypes.flatMap((lw) => inspectionsByWorkTypeAndTarget.get(`${lw}::${target}`) || [])
    ].filter((i) => !area || i.areas?.includes(area));
    if (!candidates.length) return undefined;
    // Each bucket is already sorted newest-first on its own, but merging two
    // buckets (current + legacy name) doesn't preserve that — pick the true
    // max instead of just candidates[0].
    return candidates.reduce((best, c) => (c.createdAt > best.createdAt ? c : best)).result;
  }

  // Finishing & Handover is the final gate for a flat — it shows up in the
  // picker like any other checklist, but can't actually be filled in until
  // every unit-wise stage's LAST phase has a Pass on record for THIS unit.
  const pendingPriorStages = workType === "Finishing & Handover Inspection" && unitId
    ? UNIT_FINAL_STAGES.filter((stage) => latestResult(stage, unitId) !== "Pass")
    : [];
  const blockedByPriorStages = workType === "Finishing & Handover Inspection" && !!unitId && pendingPriorStages.length > 0;

  // Every OTHER phase (2nd onward) of a timed group is gated the same way,
  // one step at a time, against the phase immediately before it — Before
  // Pour must Pass before During Pour unlocks, During Pour before After
  // Pour, and so on. Waterproofing is gated per wet area: each selected
  // area has to have passed the previous phase on its own, since one
  // bathroom finishing its flood test doesn't mean the kitchen has.
  const phaseInfo = PHASE_LOOKUP.get(workType);
  const priorPhaseWorkType = phaseInfo && phaseInfo.phaseIndex > 0
    ? phaseWorkType(phaseInfo.group, phaseInfo.group.phases[phaseInfo.phaseIndex - 1])
    : null;
  const scopeKeyReady = phaseInfo?.group.scope === "floor" ? !!floorId : !!unitId;
  const pendingPriorAreas = phaseInfo?.group.scope === "unit-area" && priorPhaseWorkType && unitId
    ? selectedAreas.filter((area) => latestResult(priorPhaseWorkType, unitId, area) !== "Pass")
    : [];
  // R.C.C. Slab Inspection (scope "floor") is excluded here — Before/During/
  // After Pour get checked off slab by slab (see "Select Slabs" below), so
  // gating the whole floor's phase on an earlier phase's Pass doesn't match
  // how it's actually inspected: a floor with several slabs can have Before
  // Pour done on one slab and During Pour already starting on another.
  const blockedByPriorPhase = !!priorPhaseWorkType && scopeKeyReady && phaseInfo!.group.scope !== "floor" && (
    phaseInfo!.group.scope === "unit-area"
      ? selectedAreas.length > 0 && pendingPriorAreas.length > 0
      : latestResult(priorPhaseWorkType, unitId) !== "Pass"
  );
  const priorPhaseMessage = phaseInfo?.group.scope === "unit-area"
    ? `"${priorPhaseWorkType}" hasn't passed yet for: ${pendingPriorAreas.join(", ")}`
    : `"${priorPhaseWorkType}" hasn't passed yet for this ${phaseInfo?.group.scope === "floor" ? "floor" : "flat"}`;

  // Floor-to-floor is a heads-up only, never a hard block (teams asked for
  // flexibility here) — the inspector can still proceed, but sees which
  // earlier floor(s) haven't finished their own Structure stage yet.
  const structureGroup = PHASE_GROUPS.find((g) => g.name === "R.C.C. Slab Inspection" && g.phases.length > 0);
  const structureLastPhase = structureGroup ? phaseWorkType(structureGroup, structureGroup.phases[structureGroup.phases.length - 1]) : "";
  function floorPassed(fId: string): boolean {
    const arr = inspectionsByWorkTypeAndTarget.get(`${structureLastPhase}::floor:${fId}`);
    return arr?.[0]?.result === "Pass";
  }
  const earlierFloorsNotStructurallyDone = structureGroup && workType && PHASE_LOOKUP.get(workType)?.group === structureGroup && floor
    ? floors.filter((f) => (f.seq || 0) < (floor.seq || 0) && !floorPassed(f.id))
    : [];

  // VMS Work Order/Item picker is an OPTIONAL manual reference only — a QC
  // Unit has no reliable key back to a VMS scope-item/location (see the
  // QualityInspection interface's doc comment in types/index.ts), so this
  // is never auto-matched or auto-filtered by the unit chosen above. It is
  // keyed by the project's VMS code, two steps (Work Order, then Item)
  // same as the original VMS item picker pattern.
  const projectEntry = (workItems && workItems.available && project)
    ? workItems.projects.find((p) => p.projectCode === project.code)
    : null;
  const workOrderEntry = projectEntry?.workOrders.find((w) => w.workOrderNo === workOrderNo) || null;
  const itemEntry = workOrderEntry?.items.find((i) => i.itemId === itemId) || null;

  // Previous Similar Issues — only ever matched by the same, explicitly
  // picked VMS itemId across OTHER real floors (never guessed from free-text
  // description — this is purely informational history for the inspector).
  const similarIssues = useMemo(() => {
    if (!itemId) return [];
    return allInspections
      .filter((i) => i.itemId === itemId && i.floorId !== floorId && i.result !== "Pass")
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 5);
  }, [allInspections, itemId, floorId]);

  async function save() {
    if (!projectId || floorIds.length === 0) { toast("Project and at least one Floor are required"); return; }
    if (!workType) { toast("Select a checklist (Work Type) first"); return; }
    if (flatWise && !unitId) { toast("Pick the flat — Brickwork and the work after it is inspected flat by flat"); return; }
    if (blockedByPriorStages) { toast(`Finish and pass ${pendingPriorStages.join(", ")} for this flat first`); return; }
    if (workType === "Column Inspection" && selectedColumns.length === 0) { toast("Select at least one column"); return; }
    if (workType === "R.C.C. Slab Inspection" && selectedSlabs.length === 0) { toast("Select at least one slab"); return; }
    if (requiresAreas(workType) && selectedAreas.length === 0) { toast("Select at least one area (kitchen/bathroom/balcony)"); return; }
    if (checklist.some((row) => !row.status)) { toast("Mark every checklist point as OK / Not OK / N/A"); return; }
    if (photos.length === 0 && !import.meta.env.DEV) { toast("Add at least one photo as evidence"); return; }
    if (result !== "Pass" && !remarks.trim()) { toast("Remarks are required for Fail / Rework Required"); return; }
    if (result !== "Pass" && !assignedToUserId) { toast("A responsible DRI must be assigned for Fail / Rework Required"); return; }
    if (result !== "Pass" && !targetDate) { toast("A target date is required for the corrective action"); return; }

    setSaving(true);
    const assignee = users.find((u) => u.id === assignedToUserId);
    const needsSnag = result !== "Pass";
    // A Fail/Rework from an inspector whose team leader must sign off does
    // NOT raise a snag against a DRI yet — only once that leader approves it
    // (server.js, on the pending -> approved transition). Raising it here
    // would make a snag "real" before anyone with authority had reviewed the
    // inspection that justifies it.
    const pendingApproval = !!approvalFor(data, currentUserId);
    const raiseSnagNow = needsSnag && !pendingApproval;

    // Was nextId("QI"/"SNG", coll(data,...)) — same collision class as the
    // DPR bug that caused real production data loss: two inspectors
    // submitting around the same moment, on snapshots that haven't yet seen
    // each other's save, compute the SAME next id, and the server's
    // create:true path 409s the second one away instead of silently
    // overwriting — but either way the second inspector's record never
    // actually gets created. makeTempId()'s placeholder is exchanged for a
    // real sequential id by the server (idSeq.js) before anything is
    // written, so it can't collide, and still ends up readable ("QI-0097")
    // once it syncs rather than a raw timestamp.
    const genId = (prefix: string) => makeTempId(prefix);

    const ops: any[] = [];
    const createdIds: string[] = [];
    let lastId = "", lastSnagId: string | null = null;
    for (const fId of floorIds) {
      const f = byId(floors, fId);
      const id = genId("QI");
      const snagId = raiseSnagNow ? genId("SNG") : null;
      lastId = id; lastSnagId = snagId;
      createdIds.push(id);

      // With several floors picked, the flat chosen above belongs to the
      // FIRST selected floor's unit list — match it on THIS floor by name
      // (the same flat number exists under a different unit id per floor).
      const unitOnThisFloor = flatWise && unit
        ? (fId === unitListFloorId ? unit : floorUnits(data, projectId, fId).find((u) => u.name === unit.name) || null)
        : null;

      const rec: QI = {
        id,
        projectId, projectCode: project?.code || "", projectName: project?.name || "",
        floorId: fId, floorName: f?.name || "",
        // flat-wise work types also record the flat (this is what turns the flat green on the Tower Board)
        ...(unitOnThisFloor ? { unitId: unitOnThisFloor.id, unitCode: unitOnThisFloor.code, unitName: unitOnThisFloor.name } : {}),
        workOrderNo: itemEntry ? workOrderNo : undefined,
        itemId: itemEntry ? itemEntry.itemId : undefined,
        itemType: itemEntry?.itemType,
        itemDescription: itemEntry?.description,
        unit: itemEntry?.unit,
        workType,
        columns: workType === "Column Inspection" ? selectedColumns : undefined,
        slabs: workType === "R.C.C. Slab Inspection" ? selectedSlabs.map((name) => encodeSlabLabel(name, selectedSlabParts[name] || [])) : undefined,
        areas: requiresAreas(workType) ? selectedAreas : undefined,
        contractor: contractor.trim() || undefined,
        checklistItems: checklist.map((row) => ({ text: row.text, status: row.status as "OK" | "Not OK" | "N/A", remarks: row.remarks.trim() || undefined })),
        inspectionDate, result,
        remarks: remarks.trim() || undefined,
        photos,
        inspectorUserId: currentUserId || "",
        inspectorName,
        correctiveAction: needsSnag
          ? { assignedToUserId, assignedToName: assignee?.name || assignedToUserId, targetDate }
          : null,
        linkedSnagId: snagId,
        severity: needsSnag ? severity : undefined,
        reInspectionOf: reInspectOf?.id || null,
        // a team member's inspection waits for their team leader (server re-derives this)
        approval: approvalFor(data, currentUserId),
        createdAt: Date.now()
      };

      ops.push(
        { op: "upsert", coll: "qualityInspections", create: true, rec },
        buildEventOp(currentUserId, "QUALITY_INSPECTION", id, "", `Quality Inspection · ${result} · ${rec.floorName}${rec.unitName ? " / " + rec.unitName : ""}`)
      );
      if (raiseSnagNow && snagId) {
        // Location always in the title — never just the VMS item description
        // — so the snag/quality observation is unambiguous on the DRI
        // dashboard and in their failure history, even if a VMS item was
        // also picked.
        const location = rec.unitName ? `${rec.floorName} / ${rec.unitName}` : rec.floorName;
        const label = itemEntry?.description ? `${location} · ${itemEntry.description}` : location;
        ops.push({
          op: "upsert", coll: "snags", create: true,
          rec: {
            id: snagId,
            projectId,
            floorId: fId,
            ...(rec.unitId ? { unitId: rec.unitId } : {}),
            stageId: QC_INSPECTION_STAGE_ID,
            qualityInspectionId: id,
            title: `Quality ${result} — ${label}`,
            description: remarks.trim(),
            severity,
            status: "Open",
            raisedBy: currentUserId || "",
            raisedAt: Date.now(),
            assignedTo: assignedToUserId,
            dueAt: new Date(targetDate).getTime() || null,
            photos,
            comments: []
          }
        });
      }
    }

    const synced = await apply(ops);
    setSaving(false);
    for (const id of createdIds) patchQiPhotosInBackground(id, photos);
    // apply() already showed its own "Offline — will save automatically"
    // toast when it only got queued — showing a plain "recorded" message
    // on top of that here would just overwrite it (toast() only ever
    // shows the last call), making an unsaved-to-server submission look
    // identical to a real one. Only claim success when it actually synced.
    toast(
      !synced
        ? "Saved on this device — will finish submitting once you're back online"
        : floorIds.length > 1
          ? `Inspection recorded for ${floorIds.length} floors`
          : raiseSnagNow ? `Inspection recorded · Snag ${displayId(lastSnagId)} raised`
          : needsSnag ? "Inspection recorded · awaiting your team leader's approval before a snag is raised"
          : "Inspection recorded"
    );
    onClose();
  }

  return (
    <SidePanel
      open={open}
      wide
      icon={<NavIcon name="eye" size={18} />}
      title={reInspectOf ? "Re-inspect" : "New Inspection"}
      desc={reInspectOf ? `Re-checking: ${reInspectOf.floorName}${reInspectOf.unitName ? " / " + reInspectOf.unitName : ""}` : "Record a Pass/Fail/Rework Required result against a real Floor."}
      onClose={guardedClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={guardedClose}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={saving || blockedByPriorStages}>{saving ? "Saving…" : "Save Inspection"}</button>
        </>
      }
    >
      <div className="form-grid">
        <div className="field">
          <label>Project *</label>
          <SearchDropdown
            value={projectId}
            disabled={!!reInspectOf}
            onChange={(v) => {
              setProjectId(v); setFloorIds([]); setUnitId("");
              // Column/Slab Master is per-project — a selection made under
              // the old project would otherwise survive the switch and get
              // submitted against the new one, where it may not even exist.
              setSelectedColumns([]);
              setSelectedSlabs([]); setSelectedSlabParts({}); setAddingCustomSlab(false); setCustomSlabText("");
            }}
            options={[{ value: "", label: "Select project…" }, ...allProjects.map((p) => ({ value: p.id, label: `${p.code} — ${p.name}` }))]}
          />
        </div>
        <div className="field">
          <label>Floor *</label>
          <SearchDropdown
            multi
            multiValue={floorIds}
            onChangeMulti={setFloorIds}
            disabled={!!reInspectOf || !projectId}
            options={[...floors.map((f) => ({ value: f.id, label: f.name }))]}
          />
          <div className="text-[11px] text-[var(--text-muted)] mt-1">Pick more than one only for exterior Brickwork &amp; Plaster work done across floors together (scaffolding).</div>
        </div>

        {itemId && similarIssues.length > 0 && (
          <div className="field full">
            <label>Previous Similar Issues (same work item, other units)</label>
            <div className="flex flex-col gap-1.5 border border-[var(--border)] rounded-radius-md p-2.5 bg-[var(--surface-muted)]">
              {similarIssues.map((s) => (
                <div key={s.id} className="text-[11.5px]">
                  <Badge color={s.result === "Fail" ? "red" : "amber"}>{s.result}</Badge>{" "}
                  <span className="font-medium">{s.floorName}</span> · {s.inspectionDate}
                  {s.remarks && <div className="text-[var(--text-muted)] mt-0.5">{s.remarks}</div>}
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="field full">
          <label>Checklist (Work Type) *</label>
          <SearchDropdown
            value={workType}
            disabled={!!reInspectOf || floorIds.length === 0}
            onChange={onWorkTypeChange}
            options={[{ value: "", label: floorIds.length === 0 ? "Select a floor first…" : "Select checklist…" }, ...(multiFloor ? MULTI_FLOOR_WORK_TYPES : WORK_TYPES).map((wt) => ({ value: wt, label: wt }))]}
          />
          {multiFloor && <div className="text-[11px] text-[var(--text-muted)] mt-1">Multiple floors picked — only the exterior Brickwork &amp; Plaster checks apply across floors.</div>}
        </div>

        {flatWise && (
          <div className="field full">
            <label>Flat / Unit *</label>
            <SearchDropdown
              value={unitId}
              disabled={!!reInspectOf || !unitListFloorId}
              onChange={setUnitId}
              options={[{ value: "", label: unitListFloorId ? "Select flat…" : "Select a floor first…" }, ...units.map((u) => ({ value: u.id, label: u.name }))]}
            />
            <div className="text-[11px] text-[var(--text-muted)] mt-1">
              {multiFloor
                ? `Same flat name (e.g. "${unit?.name || "101"}") is matched on every selected floor — one record per floor.`
                : `${workType} is checked flat by flat — pick the flat this inspection is for.`}
            </div>
          </div>
        )}

        {blockedByPriorStages && (
          <div className="field full">
            <div className="text-[12.5px] font-semibold p-3 rounded-radius-md" style={{ background: "rgba(239,68,68,0.08)", color: "var(--color-fail)" }}>
              This is the final gate — it can't be filled in until every earlier stage has passed for this flat. Still pending: {pendingPriorStages.join(", ")}.
            </div>
          </div>
        )}

        {blockedByPriorPhase && (
          <div className="field full">
            <div className="text-[12.5px] font-semibold p-3 rounded-radius-md" style={{ background: "rgba(217,119,6,0.08)", color: "#d97706" }}>
              Heads up: {priorPhaseMessage} — you can still proceed.
            </div>
          </div>
        )}

        {earlierFloorsNotStructurallyDone.length > 0 && (
          <div className="field full">
            <div className="text-[12.5px] font-semibold p-3 rounded-radius-md" style={{ background: "rgba(217,119,6,0.08)", color: "#d97706" }}>
              Heads up: {earlierFloorsNotStructurallyDone.map((f) => f.name).join(", ")} {earlierFloorsNotStructurallyDone.length === 1 ? "hasn't" : "haven't"} finished Structure (After Casting) yet — pouring on this floor ahead of that is out of sequence, though you can still proceed.
            </div>
          </div>
        )}

        {workType === "Column Inspection" && (
          <div className="field full">
            <label>Select Columns *</label>
            <SearchDropdown
              multi
              multiValue={selectedColumns}
              onChangeMulti={setSelectedColumns}
              options={columnOptions.map((c) => ({ value: c, label: c }))}
            />
            <div className="text-[11px] text-[var(--text-muted)] mt-1">{selectedColumns.length} of {columnOptions.length} column{selectedColumns.length === 1 ? "" : "s"} selected.</div>
          </div>
        )}

        {workType === "R.C.C. Slab Inspection" && (
          <div className="field full">
            <label>Select Slabs *</label>
            <SearchDropdown
              multi
              multiValue={selectedSlabs}
              onChangeMulti={(vals) => {
                if (vals.includes("__custom__")) { setAddingCustomSlab(true); setSelectedSlabs(vals.filter((v) => v !== "__custom__")); }
                else {
                  setSelectedSlabs(vals);
                  setSelectedSlabParts((prev) => Object.fromEntries(Object.entries(prev).filter(([name]) => vals.includes(name))));
                }
              }}
              options={[...slabOptions.map((s) => ({ value: s, label: s })), { value: "__custom__", label: "Custom…" }]}
              onCreate={addCustomSlab}
            />
            {addingCustomSlab && (
              <div className="flex gap-1.5 mt-1.5">
                <input
                  className="input" autoFocus placeholder="Type a custom slab name"
                  value={customSlabText} onChange={(e) => setCustomSlabText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && customSlabText.trim()) addCustomSlab(customSlabText.trim()); }}
                />
                <button
                  type="button" className="btn btn-secondary" style={{ flexShrink: 0 }}
                  onClick={() => { if (customSlabText.trim()) addCustomSlab(customSlabText.trim()); }}
                >Add</button>
              </div>
            )}
            {selectedSlabs.length > 0 && (
              <div className="flex flex-col gap-2.5 mt-2">
                {selectedSlabs.map((name) => (
                  <div key={name}>
                    <label className="text-[12px] font-medium">{name} — Part(s)</label>
                    <SearchDropdown
                      multi
                      multiValue={selectedSlabParts[name] || []}
                      onChangeMulti={(vals) => setSelectedSlabParts((prev) => ({ ...prev, [name]: vals }))}
                      options={SLAB_PARTS.map((p) => ({ value: p, label: p }))}
                    />
                  </div>
                ))}
                <div className="text-[11px] text-[var(--text-muted)]">Optional — pick Part A/B/C only if that slab was cast/inspected in sections; leave unpicked to cover the whole slab.</div>
              </div>
            )}
            <div className="text-[11px] text-[var(--text-muted)] mt-1">{selectedSlabs.length} slab{selectedSlabs.length === 1 ? "" : "s"} selected.</div>
          </div>
        )}

        {requiresAreas(workType) && (
          <div className="field full">
            <label>Select Areas *</label>
            <SearchDropdown
              multi
              multiValue={selectedAreas}
              onChangeMulti={(vals) => {
                if (vals.includes("__custom__")) { setAddingCustomArea(true); setSelectedAreas(vals.filter((v) => v !== "__custom__")); }
                else setSelectedAreas(vals);
              }}
              options={[...areaOptions.map((a) => ({ value: a, label: a })), { value: "__custom__", label: "Custom…" }]}
              onCreate={addCustomArea}
            />
            {addingCustomArea && (
              <div className="flex gap-1.5 mt-1.5">
                <input
                  className="input" autoFocus placeholder="Type a custom area name"
                  value={customAreaText} onChange={(e) => setCustomAreaText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && customAreaText.trim()) addCustomArea(customAreaText.trim()); }}
                />
                <button
                  type="button" className="btn btn-secondary" style={{ flexShrink: 0 }}
                  onClick={() => { if (customAreaText.trim()) addCustomArea(customAreaText.trim()); }}
                >Add</button>
              </div>
            )}
            <div className="text-[11px] text-[var(--text-muted)] mt-1">Waterproofing is checked per wet area, not the whole flat — {selectedAreas.length} area{selectedAreas.length === 1 ? "" : "s"} selected.</div>
          </div>
        )}

        {checklist.length > 0 && !blockedByPriorStages && (
          <div className="field full">
            <div className="overflow-x-auto border border-[var(--border)] rounded-radius-md">
              <table className="w-full text-[12px] border-collapse">
                <thead>
                  <tr className="text-left text-[10.5px] font-bold uppercase tracking-wide text-[var(--text-muted)] bg-[var(--bg-subtle)]">
                    <th className="p-2 w-8">#</th>
                    <th className="p-2">Inspection / Check Point</th>
                    <th className="p-2 w-[220px]">Status *</th>
                    <th className="p-2 w-[180px]">Remarks</th>
                  </tr>
                </thead>
                <tbody>
                  {checklist.map((row, idx) => (
                    <tr key={idx} className="border-t border-[var(--border)] align-top">
                      <td className="p-2 text-[var(--text-muted)]">{idx + 1}</td>
                      <td className="p-2">{row.text}</td>
                      <td className="p-2">
                        <div className="flex gap-2.5 flex-wrap">
                          {CHECKLIST_STATUSES.map((st) => (
                            <label key={st} className="flex items-center gap-1 text-[11.5px] cursor-pointer whitespace-nowrap">
                              <input type="radio" name={`checklist-${idx}`} checked={row.status === st} onChange={() => setItemStatus(idx, st)} />
                              {st}
                            </label>
                          ))}
                        </div>
                      </td>
                      <td className="p-2">
                        <input className="input" value={row.remarks} onChange={(e) => setItemRemarks(idx, e.target.value)} placeholder="Optional" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div className="field">
          <label>Contractor</label>
          {!customContractor ? (
            <SearchDropdown
              value={vendors.some((v) => v.vendorName === contractor) ? contractor : ""}
              searchPlaceholder="Search by name or vendor code…"
              onChange={(v) => {
                if (v === "__other__") { setCustomContractor(true); setContractor(""); }
                else setContractor(v);
              }}
              options={[
                { value: "", label: "Select contractor…" },
                ...vendors.map((v) => ({ value: v.vendorName, label: `${v.vendorName} (${v.vendorCode})` })),
                { value: "__other__", label: "Other…" }
              ]}
            />
          ) : (
            <div className="flex gap-1.5">
              <input className="input" value={contractor} onChange={(e) => setContractor(e.target.value)} placeholder="Type contractor name" autoFocus />
              <button type="button" className="btn btn-secondary" style={{ flexShrink: 0 }} onClick={() => { setCustomContractor(false); setContractor(""); }}>List</button>
            </div>
          )}
        </div>

        <div className="field">
          <label>Inspection Date *</label>
          <input className="input" type="date" value={inspectionDate} onChange={(e) => setInspectionDate(e.target.value)} />
        </div>
        <div className="field">
          <label>Result *</label>
          <SearchDropdown
            searchable={false}
            value={result}
            onChange={(v) => setResult(v as QualityInspectionResult)}
            options={RESULTS.map((r) => ({ value: r, label: r }))}
            disabled={anyNotOk}
          />
          {anyNotOk && <div className="hint">Locked to Fail — a checklist item is marked Not OK.</div>}
        </div>

        <div className="field full">
          <label>Remarks{result !== "Pass" ? " *" : ""}</label>
          <textarea className="textarea" value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder={result !== "Pass" ? "Describe the defect — required for Fail/Rework" : "Optional"} />
        </div>

        <div className="field full">
          <label>Photo Evidence <span style={{ color: "var(--danger, #d92d20)" }}>*</span></label>
          <PhotoGroupUploader label="Inspection photos (at least 1)" photos={photos} onChange={setPhotos} />
        </div>

        {result !== "Pass" && (
          <>
            <div className="field">
              <label>Severity *</label>
              <SearchDropdown
                searchable={false}
                value={severity}
                onChange={(v) => setSeverity(v as Severity)}
                options={SEVERITIES.map((sv) => ({ value: sv, label: sv }))}
              />
            </div>
            <div className="field">
              <label>Responsible DRI *</label>
              <SearchDropdown
                value={assignedToUserId}
                onChange={setAssignedToUserId}
                options={[{ value: "", label: "Select DRI…" }, ...users.map((u) => ({ value: u.id, label: u.name }))]}
              />
            </div>
            <div className="field">
              <label>Target Date *</label>
              <input className="input" type="date" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} />
            </div>
          </>
        )}
      </div>
    </SidePanel>
  );
}
