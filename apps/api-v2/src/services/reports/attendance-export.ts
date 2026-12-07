// apps/api-v2/src/services/reports/attendance-export.ts · export de REGISTROS
// (asistencias) agrupados por actividad. Honra los mismos filtros que la pantalla
// Registros (búsqueda, actividad, tipo, rango de fechas) → "lo que ves es lo que
// bajas". Tres hojas: Resumen (una fila por actividad), Por actividad (bloques con
// las personas de cada una y su subtotal) y Todos los registros (plana, con
// autofiltro, para tablas dinámicas). Correo/teléfono solo si `includeContact`.
// Cota dura de filas SIN truncado silencioso (el route responde 400 si se excede).

import ExcelJS from 'exceljs';
import { sql, type DbClient } from '@contan2/db';
import { textArgb } from '../branding-tokens.js';
import { toArgb, solidFill, brandHeaderRow, brandTitleBand, subtitleRow, type BrandPalette } from './excel-kit.js';
import { fmtDateTz, fmtTimeTz, fmtNowTz, ymdInTz } from './fmt.js';
import { TYPE_LABELS, STATUS_LABELS } from './labels.js';
import { safeFilename } from '../csv.js';

export const ATTENDANCE_EXPORT_CAP = 20_000;

export interface AttendanceExportFilters {
  pattern?: string; // ya en forma ILIKE (%…%)
  activityId?: string;
  type?: string;
  from?: Date;
  to?: Date;
}

export interface AttendanceExportRow {
  activityId: string;
  activityName: string;
  activityType: string;
  activityDate: Date | string;
  activityStatus: string;
  anonymous: boolean;
  userCode: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  children: number;
  adults: number;
  checkedInAt: Date | string | null;
  registeredAt: Date | string;
}

/** Filas del filtro + total real (para detectar exceso sin traerlas todas). */
export async function loadAttendanceForExport(
  db: DbClient,
  orgId: string,
  f: AttendanceExportFilters,
): Promise<{ rows: AttendanceExportRow[]; total: number }> {
  let q = db
    .selectFrom('attendance as a')
    .innerJoin('activities as act', 'act.id', 'a.activity_id')
    .leftJoin('users as u', 'u.id', 'a.user_id')
    .where('a.organization_id', '=', orgId);
  if (f.activityId) q = q.where('a.activity_id', '=', f.activityId);
  if (f.type) q = q.where('act.type', '=', f.type as never);
  if (f.from) q = q.where(sql<boolean>`coalesce(a.checked_in_at, a.registered_at) >= ${f.from}`);
  if (f.to) q = q.where(sql<boolean>`coalesce(a.checked_in_at, a.registered_at) <= ${f.to}`);
  if (f.pattern) {
    const p = f.pattern;
    q = q.where((eb) => eb.or([
      eb('a.user_code', 'ilike', p),
      eb('u.first_name', 'ilike', p),
      eb('u.last_name', 'ilike', p),
      eb('a.activity_name', 'ilike', p),
    ]));
  }
  const count = await q.select(sql<string>`count(*)`.as('n')).executeTakeFirstOrThrow();
  const total = Number(count.n);
  if (total > ATTENDANCE_EXPORT_CAP) return { rows: [], total };

  const rows = await q
    .select([
      'a.activity_id as activityId', 'act.name as activityName', 'act.type as activityType',
      'act.date as activityDate', 'act.status as activityStatus',
      'a.anonymous as anonymous', 'a.user_code as userCode',
      'u.first_name as firstName', 'u.last_name as lastName', 'u.email as email', 'u.phone as phone',
      'a.companions_children as children', 'a.companions_adults as adults',
      'a.checked_in_at as checkedInAt', 'a.registered_at as registeredAt',
    ])
    // Actividad más reciente primero; dentro, por orden de llegada.
    .orderBy('act.date', 'desc')
    .orderBy('act.id')
    .orderBy(sql`coalesce(a.checked_in_at, a.registered_at)`, 'asc')
    .orderBy('a.id')
    .execute();
  return { rows: rows as unknown as AttendanceExportRow[], total };
}

export interface AttendanceGroup {
  activityId: string;
  name: string;
  type: string;
  date: Date | string;
  status: string;
  rows: AttendanceExportRow[];
  checkedIn: number;   // registros con llegada
  companions: number;  // acompañantes de los que llegaron
  people: number;      // checkedIn + companions
  reserved: number;    // reservas sin llegar (registros)
}

/** Agrupa preservando el orden de llegada de las filas (ya ordenadas por actividad). */
export function groupByActivity(rows: readonly AttendanceExportRow[]): AttendanceGroup[] {
  const map = new Map<string, AttendanceGroup>();
  for (const r of rows) {
    let g = map.get(r.activityId);
    if (!g) {
      g = { activityId: r.activityId, name: r.activityName, type: r.activityType, date: r.activityDate,
        status: r.activityStatus, rows: [], checkedIn: 0, companions: 0, people: 0, reserved: 0 };
      map.set(r.activityId, g);
    }
    g.rows.push(r);
    if (r.checkedInAt) {
      g.checkedIn += 1;
      g.companions += r.children + r.adults;
      g.people += 1 + r.children + r.adults;
    } else {
      g.reserved += 1;
    }
  }
  return [...map.values()];
}

export interface AttendanceExportOrg { name: string; primaryColor: string | null }
export interface AttendanceExportMeta { filtersLabel: string; includeContact: boolean }

const typeLabel = (t: string): string => TYPE_LABELS[t] ?? t;
const statusLabel = (s: string): string => STATUS_LABELS[s] ?? s;
const fmtDay = (v: Date | string): string => fmtDateTz(v, { day: '2-digit', month: '2-digit', year: 'numeric' });
const fmtDayTime = (v: Date | string): string => `${fmtDay(v)} ${fmtTimeTz(v)}`;
const personName = (r: AttendanceExportRow): string =>
  r.anonymous ? 'Anónimo' : `${r.firstName ?? ''} ${r.lastName ?? ''}`.trim() || 'Visitante';
const rowStatus = (r: AttendanceExportRow): string => (r.checkedInAt ? 'Asistió' : 'Reserva sin llegar');

const SUMMARY_HEADERS = ['Actividad', 'Tipo', 'Fecha', 'Estado', 'Registros con llegada', 'Acompañantes', 'Personas', 'Reservas sin llegar'] as const;
const PERSON_HEADERS = ['N.º', 'Nombre', 'Código', 'Niños', 'Adultos', 'Personas', 'Estado', 'Registrado el'] as const;
const CONTACT_HEADERS = ['Correo', 'Teléfono'] as const;

function personCells(r: AttendanceExportRow, n: number, includeContact: boolean): Array<string | number> {
  const base: Array<string | number> = [
    n, personName(r), r.userCode ?? '', r.children, r.adults, 1 + r.children + r.adults,
    rowStatus(r), fmtDayTime(r.checkedInAt ?? r.registeredAt),
  ];
  return includeContact ? [...base, r.email ?? '', r.phone ?? ''] : base;
}

const colLetter = (n: number): string => String.fromCharCode(64 + n); // ≤ 26 columnas

export function buildAttendanceExportWorkbook(
  org: AttendanceExportOrg,
  meta: AttendanceExportMeta,
  groups: readonly AttendanceGroup[],
): ExcelJS.Workbook {
  const p: BrandPalette = { brand: toArgb(org.primaryColor), brandText: textArgb(org.primaryColor ?? '#f39228') };
  const wb = new ExcelJS.Workbook();
  wb.creator = org.name;
  const totalRows = groups.reduce((s, g) => s + g.rows.length, 0);
  const sub = `${meta.filtersLabel} · ${groups.length} actividad${groups.length === 1 ? '' : 'es'} · ${totalRows} registro${totalRows === 1 ? '' : 's'} · Generado el ${fmtNowTz()}`;

  // ── Hoja 1 · Resumen ──────────────────────────────────────────────────────
  const ws1 = wb.addWorksheet('Resumen');
  brandTitleBand(ws1, `${org.name} · Registros por actividad`, SUMMARY_HEADERS.length, p, 'left');
  subtitleRow(ws1, 2, SUMMARY_HEADERS.length, sub);
  brandHeaderRow(ws1, 4, SUMMARY_HEADERS, p, { height: 20 });
  for (const g of groups) {
    ws1.addRow([g.name, typeLabel(g.type), fmtDay(g.date), statusLabel(g.status), g.checkedIn, g.companions, g.people, g.reserved]);
  }
  if (groups.length > 0) {
    const first = 5;
    const last = 4 + groups.length;
    const tot = ws1.addRow(['Total', '', '', '', null, null, null, null]);
    tot.font = { bold: true };
    ([5, 6, 7, 8] as const).forEach((c, i) => {
      const key = (['checkedIn', 'companions', 'people', 'reserved'] as const)[i]!;
      tot.getCell(c).value = {
        formula: `SUM(${colLetter(c)}${first}:${colLetter(c)}${last})`,
        result: groups.reduce((s, g) => s + g[key], 0),
      };
    });
  }
  [44, 16, 12, 12, 20, 15, 11, 19].forEach((w, i) => { ws1.getColumn(i + 1).width = w; });
  ws1.views = [{ state: 'frozen', ySplit: 4 }];

  // ── Hoja 2 · Por actividad (bloques) ──────────────────────────────────────
  const headers2 = meta.includeContact ? [...PERSON_HEADERS, ...CONTACT_HEADERS] : [...PERSON_HEADERS];
  const n2 = headers2.length;
  const ws2 = wb.addWorksheet('Por actividad');
  brandTitleBand(ws2, `${org.name} · Personas por actividad`, n2, p, 'left');
  subtitleRow(ws2, 2, n2, sub);
  let r = 4;
  for (const g of groups) {
    ws2.mergeCells(r, 1, r, n2);
    const band = ws2.getCell(r, 1);
    band.value = `${g.name} · ${typeLabel(g.type)} · ${fmtDay(g.date)} · ${statusLabel(g.status)}`;
    band.font = { bold: true, size: 12 };
    band.fill = solidFill('FFF1F1F1');
    ws2.getRow(r).height = 20;
    r += 1;
    brandHeaderRow(ws2, r, headers2, p);
    r += 1;
    g.rows.forEach((row, i) => {
      personCells(row, i + 1, meta.includeContact).forEach((v, ci) => { ws2.getCell(r, ci + 1).value = v; });
      r += 1;
    });
    ws2.getCell(r, 2).value = `Subtotal: ${g.people} persona${g.people === 1 ? '' : 's'} en sala (${g.checkedIn} registro${g.checkedIn === 1 ? '' : 's'} + ${g.companions} acompañante${g.companions === 1 ? '' : 's'})${g.reserved ? ` · ${g.reserved} reserva${g.reserved === 1 ? '' : 's'} sin llegar` : ''}`;
    ws2.getCell(r, 2).font = { bold: true };
    r += 2; // fila en blanco entre actividades
  }
  [6, 32, 14, 8, 9, 10, 18, 18, 32, 16].slice(0, n2).forEach((w, i) => { ws2.getColumn(i + 1).width = w; });

  // ── Hoja 3 · Todos los registros (plana, filtrable) ───────────────────────
  const lead = ['Actividad', 'Tipo', 'Fecha de la actividad'];
  const headers3 = [...lead, ...headers2.slice(1)]; // sin N.º
  const n3 = headers3.length;
  const ws3 = wb.addWorksheet('Todos los registros');
  brandHeaderRow(ws3, 1, headers3, p, { height: 20 });
  for (const g of groups) {
    for (const row of g.rows) {
      ws3.addRow([g.name, typeLabel(g.type), fmtDay(g.date), ...personCells(row, 0, meta.includeContact).slice(1)]);
    }
  }
  [40, 16, 20, 32, 14, 8, 9, 10, 18, 18, 32, 16].slice(0, n3).forEach((w, i) => { ws3.getColumn(i + 1).width = w; });
  ws3.views = [{ state: 'frozen', ySplit: 1 }];
  ws3.autoFilter = `A1:${colLetter(n3)}${Math.max(1, totalRows + 1)}`;

  return wb;
}

export function attendanceExportFilename(now: Date = new Date()): string {
  return safeFilename(`registros-por-actividad_${ymdInTz(now)}.xlsx`);
}
