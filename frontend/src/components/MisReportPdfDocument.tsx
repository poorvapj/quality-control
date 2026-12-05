import React from "react";
import { Document, Page, View, Text, StyleSheet, pdf } from "@react-pdf/renderer";

const ORANGE = "#FF7A00";
const DARK = "#111827";
const MID = "#374151";
const GRAY = "#6B7280";
const LIGHT = "#F9FAFB";
const BORDER = "#D1D5DB";
const HDR_BG = "#1F2937";
const RED = "#DC2626";
const GREEN = "#16A34A";

const S = StyleSheet.create({
  page: { padding: 36, fontSize: 9, fontFamily: "Helvetica", color: DARK, backgroundColor: "#fff" },
  headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 14, paddingBottom: 10, borderBottomWidth: 2, borderBottomColor: ORANGE },
  logoName: { fontSize: 16, fontFamily: "Helvetica-Bold", color: DARK },
  logoSub: { fontSize: 8, color: GRAY, marginTop: 2 },
  docTitle: { textAlign: "right" },
  docMain: { fontSize: 14, fontFamily: "Helvetica-Bold", color: ORANGE },
  docSub: { fontSize: 9, color: MID, marginTop: 3 },
  table: { borderWidth: 1, borderColor: BORDER, borderRadius: 3, marginBottom: 9, overflow: "hidden" },
  secHeader: { backgroundColor: ORANGE, paddingVertical: 4, paddingHorizontal: 10 },
  secTitle: { fontFamily: "Helvetica-Bold", color: "#fff", fontSize: 9, textTransform: "uppercase" },
  row: { flexDirection: "row", borderTopWidth: 1, borderTopColor: BORDER },
  rowAlt: { flexDirection: "row", borderTopWidth: 1, borderTopColor: BORDER, backgroundColor: LIGHT },
  cellLabel: { flex: 1.4, padding: "4px 10px", fontSize: 8.5, color: MID },
  cellVal: { flex: 1, padding: "4px 10px", fontSize: 8.5, color: DARK, textAlign: "right", fontFamily: "Helvetica-Bold" },
  hdr: { flexDirection: "row", backgroundColor: HDR_BG, padding: "4px 8px" },
  hdrText: { color: "#fff", fontFamily: "Helvetica-Bold", fontSize: 8 },
  col: { flex: 1, fontSize: 8, padding: "2px 4px" }
});

function KpiTable({ title, rows }: { title: string; rows: { label: string; value: string; color?: string }[] }) {
  return (
    <View style={S.table} wrap={false}>
      <View style={S.secHeader}><Text style={S.secTitle}>{title}</Text></View>
      {rows.map((r) => (
        <View key={r.label} style={S.row}>
          <Text style={S.cellLabel}>{r.label}</Text>
          <Text style={[S.cellVal, r.color ? { color: r.color } : {}]}>{r.value}</Text>
        </View>
      ))}
    </View>
  );
}

export interface MisReportPdfRow {
  name: string; role: string; team: string; planned: number; done: number; notDone: number;
  doneOnTime: number; doneNotOnTime: number; slaBreached: number; ratePct: number;
}

export interface MisReportPdfData {
  scopeLabel: string;
  periodLabel: string;
  generatedAt: number;
  generatedBy: string;
  kpis: { planned: number; done: number; late: number; difference: number; gapPct: number };
  rows: MisReportPdfRow[];
}

function MisDocument({ data: s }: { data: MisReportPdfData }) {
  return (
    <Document title={`MIS Report - ${s.periodLabel}`} author="Neoteric Properties">
      <Page size="A4" style={S.page}>
        <View style={S.headerRow}>
          <View>
            <Text style={S.logoName}>Neoteric Properties</Text>
            <Text style={S.logoSub}>Quality Control</Text>
          </View>
          <View style={S.docTitle}>
            <Text style={S.docMain}>MIS REPORT</Text>
            <Text style={S.docSub}>Scope: {s.scopeLabel}</Text>
            <Text style={S.docSub}>Period: {s.periodLabel}</Text>
            <Text style={S.docSub}>Generated: {new Date(s.generatedAt).toLocaleString("en-IN")} by {s.generatedBy}</Text>
          </View>
        </View>

        <KpiTable title="Summary" rows={[
          { label: "Planned", value: String(s.kpis.planned) },
          { label: "Work Done", value: String(s.kpis.done), color: GREEN },
          { label: "Late / Breached", value: String(s.kpis.late), color: s.kpis.late > 0 ? RED : undefined },
          { label: "Difference (Planned - Done)", value: String(s.kpis.difference) },
          { label: "MIS Gap %", value: `${s.kpis.gapPct}%`, color: s.kpis.gapPct > 0 ? RED : GREEN }
        ]} />

        <View style={S.table}>
          <View style={S.secHeader}><Text style={S.secTitle}>User-wise Performance ({s.rows.length})</Text></View>
          <View style={S.hdr} wrap={false}>
            <Text style={[S.col, S.hdrText, { flex: 1.3 }]}>Name</Text>
            <Text style={[S.col, S.hdrText, { flex: 1 }]}>Role</Text>
            <Text style={[S.col, S.hdrText, { flex: 1 }]}>Team</Text>
            <Text style={[S.col, S.hdrText, { flex: 0.7 }]}>Planned</Text>
            <Text style={[S.col, S.hdrText, { flex: 0.7 }]}>Done</Text>
            <Text style={[S.col, S.hdrText, { flex: 0.7 }]}>Not Done</Text>
            <Text style={[S.col, S.hdrText, { flex: 0.8 }]}>On Time</Text>
            <Text style={[S.col, S.hdrText, { flex: 0.8 }]}>Late</Text>
            <Text style={[S.col, S.hdrText, { flex: 0.7 }]}>Rate</Text>
          </View>
          {s.rows.length === 0 ? (
            <View style={S.row}><Text style={[S.col, { padding: "6px 10px", color: GRAY, flex: 8 }]}>No users match these filters.</Text></View>
          ) : s.rows.map((r, i) => (
            <View key={i} style={i % 2 === 0 ? S.row : S.rowAlt} wrap={false}>
              <Text style={[S.col, { flex: 1.3 }]}>{r.name}</Text>
              <Text style={[S.col, { flex: 1 }]}>{r.role}</Text>
              <Text style={[S.col, { flex: 1 }]}>{r.team}</Text>
              <Text style={[S.col, { flex: 0.7 }]}>{r.planned}</Text>
              <Text style={[S.col, { flex: 0.7, color: GREEN }]}>{r.done}</Text>
              <Text style={[S.col, { flex: 0.7, color: r.notDone > 0 ? RED : DARK }]}>{r.notDone}</Text>
              <Text style={[S.col, { flex: 0.8 }]}>{r.doneOnTime}</Text>
              <Text style={[S.col, { flex: 0.8 }]}>{r.doneNotOnTime}</Text>
              <Text style={[S.col, { flex: 0.7, fontFamily: "Helvetica-Bold", color: r.ratePct < 0 ? RED : GREEN }]}>{r.ratePct > 0 ? "+" : ""}{r.ratePct}%</Text>
            </View>
          ))}
        </View>
      </Page>
    </Document>
  );
}

export async function downloadMisReportPdf(data: MisReportPdfData) {
  const blob = await pdf(<MisDocument data={data} />).toBlob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const slug = data.periodLabel.replace(/[^\w]+/g, "-");
  a.download = `MIS-Report-${slug}.pdf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
