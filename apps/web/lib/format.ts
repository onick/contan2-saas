// lib/format.ts — formateadores de fecha, número y tiempo relativo.
// Todos usan Intl con timeZone explícito (por defecto 'America/Santo_Domingo')
// para que servidor y cliente coincidan aunque el sistema tenga otra zona horaria.

const DEFAULT_TZ = 'America/Santo_Domingo';

export interface FormatOpts { timeZone?: string }

export function fecha(d: Date | string, opts?: FormatOpts): string {
  return new Intl.DateTimeFormat('es-DO', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: opts?.timeZone ?? DEFAULT_TZ,
  }).format(new Date(d));
}

export function hora(d: Date | string, opts?: FormatOpts): string {
  return new Intl.DateTimeFormat('es-DO', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: opts?.timeZone ?? DEFAULT_TZ,
  }).format(new Date(d));
}

export function fechaHora(d: Date | string, opts?: FormatOpts): string {
  const dt = new Date(d);
  return `${fecha(dt, opts)} · ${hora(dt, opts)}`;
}

export function numero(n: number, _opts?: FormatOpts): string {
  return new Intl.NumberFormat('es-DO').format(n);
}

export function porcentaje(n: number, _opts?: FormatOpts): string {
  return new Intl.NumberFormat('es-DO', {
    style: 'percent',
    maximumFractionDigits: 1,
  }).format(n / 100);
}

// Tiempo relativo: "hace 5 min", "hace 2 h", "ayer" (día calendario anterior en
// la zona), "hace N días" (<7 días calendario); a partir de 7 días: fecha(d).
// ahora acepta Date | string | number (ms); por defecto usa Date.now().
export function haceTiempo(
  d: Date | string,
  ahora?: Date | string | number,
  opts?: FormatOpts,
): string {
  const tz = opts?.timeZone ?? DEFAULT_TZ;
  const nowMs = typeof ahora === 'number' ? ahora
    : ahora !== undefined ? new Date(ahora).getTime()
    : Date.now();
  const diff = Math.max(0, nowMs - new Date(d).getTime());
  const min = Math.floor(diff / 60_000);
  if (min < 1) return 'ahora mismo';
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `hace ${h} h`;
  // Comparar días calendario en la zona horaria (evita "ayer" para días de hace 2+)
  const dayStr = (ms: number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
  const calDiff = Math.round(
    (Date.parse(dayStr(nowMs) + 'T00:00:00Z') - Date.parse(dayStr(new Date(d).getTime()) + 'T00:00:00Z'))
    / 86_400_000,
  );
  if (calDiff === 1) return 'ayer';
  if (calDiff < 7) return `hace ${calDiff} días`;
  return fecha(d, opts);
}

// ── Zona del centro ──────────────────────────────────────────────────────────
// La fecha de una actividad se muestra y se captura SIEMPRE en la zona del
// centro, nunca en la del proceso (el servidor de Next corre en UTC) ni en la
// del dispositivo. Estos helpers son la única vía para pasar entre un instante
// (ISO) y el reloj de pared de la zona.

export const TENANT_TZ = DEFAULT_TZ;

const FECHA_CORTA = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short', year: 'numeric', timeZone: DEFAULT_TZ });

/** "26 nov 2026" en la zona del centro. */
export function fechaCorta(d: Date | string): string {
  return FECHA_CORTA.format(new Date(d));
}

interface Wall { y: number; m: number; d: number; h: number; mi: number }

// Reloj de pared de un instante en la zona.
function wallParts(ms: number, timeZone: string): Wall {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(ms);
  const n = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour'), mi: n('minute') };
}

// Reloj de pared en la zona → instante (ms). Resta el desfase de la zona en ese momento.
function wallToMs(w: Wall, timeZone: string): number {
  const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi);
  const back = wallParts(asUtc, timeZone);
  const offset = Date.UTC(back.y, back.m - 1, back.d, back.h, back.mi) - asUtc;
  return asUtc - offset;
}

const p2 = (n: number) => String(n).padStart(2, '0');

/** ISO → "YYYY-MM-DDTHH:mm" en el reloj de la zona (valor de un campo de fecha y hora). '' si falta o es inválido. */
export function isoToZonedInput(iso: string | null | undefined, opts?: FormatOpts): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return '';
  const w = wallParts(ms, opts?.timeZone ?? DEFAULT_TZ);
  return `${w.y}-${p2(w.m)}-${p2(w.d)}T${p2(w.h)}:${p2(w.mi)}`;
}

const INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/;

/** "YYYY-MM-DDTHH:mm" (reloj de la zona) → ISO UTC. null si vacío o inválido. */
export function zonedInputToIso(value: string, opts?: FormatOpts): string | null {
  const m = INPUT_RE.exec(value ?? '');
  if (!m) return null;
  const w: Wall = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]), h: Number(m[4]), mi: Number(m[5]) };
  if (w.m < 1 || w.m > 12 || w.d < 1 || w.d > 31 || w.h > 23 || w.mi > 59) return null;
  const ms = wallToMs(w, opts?.timeZone ?? DEFAULT_TZ);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** Instante en que empieza (00:00) el día `YYYY-MM-DD` de la zona. */
export function zonedYmdStart(ymd: string, opts?: FormatOpts): Date {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(wallToMs({ y, m, d, h: 0, mi: 0 }, opts?.timeZone ?? DEFAULT_TZ));
}

/** Medianoche (inicio del día) de la zona para el instante dado. */
export function zonedDayStart(now: Date = new Date(), opts?: FormatOpts): Date {
  const tz = opts?.timeZone ?? DEFAULT_TZ;
  const w = wallParts(now.getTime(), tz);
  return new Date(wallToMs({ ...w, h: 0, mi: 0 }, tz));
}

/** Días calendario (en la zona) entre `d` y `now`: 0 = hoy, 1 = mañana, -1 = ayer. */
export function zonedDayDiff(d: Date | string, now: Date = new Date(), opts?: FormatOpts): number {
  const tz = opts?.timeZone ?? DEFAULT_TZ;
  const a = wallParts(new Date(d).getTime(), tz), b = wallParts(now.getTime(), tz);
  return Math.round((Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d)) / 86_400_000);
}
