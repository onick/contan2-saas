// apps/api-v2/test/attendance-export.test.ts · integration (skip sin DATABASE_URL).
// GET /attendance/export.xlsx — registros agrupados por actividad con los mismos
// filtros que el listado (+ type). RBAC (operator 403), contacto solo owner/admin,
// aislamiento por tenant, auditoría, y el filtro `type` nuevo de GET /attendance.

process.env.ROOT_DOMAIN = 'contan2.com';

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import ExcelJS from 'exceljs';
import { createDb, type Database } from '@contan2/db';
import { hashToken } from '@contan2/auth';
import { AttendanceListResponseSchema } from '@contan2/contracts';
import { buildApp } from '../src/server.js';

const DATABASE_URL = process.env.DATABASE_URL;
const run = DATABASE_URL ? describe : describe.skip;
const DAY = 86_400_000;

run('GET /attendance/export.xlsx · registros por actividad', () => {
  let db: Kysely<Database>;
  let app: FastifyInstance;
  const stamp = Date.now();
  const slug = `attex-${stamp}`;
  const host = `${slug}.contan2.com`;
  let orgId: string;
  let otherOrgId: string;
  const tokens = { admin: `attex-adm-${stamp}`, operator: `attex-op-${stamp}`, puerta: `attex-pu-${stamp}` };
  const acts = { concierto1: randomUUID(), concierto2: randomUUID(), teatro: randomUUID() };

  const get = (path: string, token = tokens.admin) =>
    app.inject({ method: 'GET', url: `/api/v2${path}`, headers: { host, cookie: `contan2_session=${token}` } });
  const book = async (qs = '', token = tokens.admin) => {
    const res = await get(`/attendance/export.xlsx${qs}`, token);
    expect(res.statusCode).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.rawPayload);
    return { res, wb };
  };
  const colValues = (ws: ExcelJS.Worksheet, col: number): string[] => {
    const out: string[] = [];
    ws.eachRow((row) => { out.push(String(row.getCell(col).value ?? '')); });
    return out;
  };

  beforeAll(async () => {
    db = createDb(DATABASE_URL);
    const mkOrg = async (s: string) => (await db.insertInto('organizations')
      .values({ slug: s, name: `Org ${s}`, status: 'active' }).returning('id').executeTakeFirstOrThrow()).id;
    orgId = await mkOrg(slug);
    otherOrgId = await mkOrg(`${slug}-b`);
    for (const [role, token] of Object.entries(tokens)) {
      const st = await db.insertInto('staff_members').values({
        organization_id: orgId, email: `${role}-${stamp}@t.local`, password_hash: 'x',
        full_name: role, status: 'active', role,
      } as never).returning('id').executeTakeFirstOrThrow();
      await db.insertInto('staff_auth_sessions').values({
        staff_member_id: st.id, token_hash: hashToken(token),
        expires_at: new Date(Date.now() + 3_600_000).toISOString(), remember_me: false,
      }).execute();
    }
    const mkAct = async (id: string, org: string, name: string, type: string, daysAgo: number) => {
      await db.insertInto('activities').values({
        id, organization_id: org, name, type, location: 'Sala',
        date: new Date(Date.now() - daysAgo * DAY).toISOString(), capacity: 100, enrolled_count: 0,
        status: 'finalizada', description: '', image_url: null, category: null,
      } as never).execute();
    };
    await mkAct(acts.concierto1, orgId, 'Concierto de Jazz', 'concierto', 3);
    await mkAct(acts.concierto2, orgId, 'Concierto Sinfónico', 'concierto', 10);
    await mkAct(acts.teatro, orgId, 'Obra de Teatro', 'teatro', 5);
    const foreign = randomUUID();
    await mkAct(foreign, otherOrgId, 'Concierto Ajeno', 'concierto', 2);

    const mkUser = async (org: string, first: string, last: string) => {
      const id = randomUUID();
      const code = `T-${randomUUID().slice(0, 8).toUpperCase()}`;
      await db.insertInto('users').values({
        id, organization_id: org, code, first_name: first, last_name: last,
        email: `${first.toLowerCase()}-${stamp}@t.local`, phone: '8095550000', visit_count: 1,
      } as never).execute();
      return { id, code };
    };
    const mkAtt = async (org: string, act: string, actName: string, u: { id: string; code: string } | null,
      o: { daysAgo: number; present?: boolean; kids?: number; adults?: number }) => {
      const at = new Date(Date.now() - o.daysAgo * DAY).toISOString();
      await db.insertInto('attendance').values({
        id: randomUUID(), organization_id: org, user_id: u?.id ?? null, activity_id: act, activity_name: actName,
        user_code: u?.code ?? null, anonymous: !u,
        companions_children: o.kids ?? 0, companions_adults: o.adults ?? 0,
        checked_in_at: o.present === false ? null : at, registered_at: at,
      } as never).execute();
    };
    const ana = await mkUser(orgId, 'Ana', 'Pérez');
    const luis = await mkUser(orgId, 'Luis', 'Gómez');
    const eva = await mkUser(otherOrgId, 'Eva', 'Ajena');
    // Jazz: Ana (+1 niño +1 adulto), Luis reserva sin llegar, 1 anónimo.
    await mkAtt(orgId, acts.concierto1, 'Concierto de Jazz', ana, { daysAgo: 3, kids: 1, adults: 1 });
    await mkAtt(orgId, acts.concierto1, 'Concierto de Jazz', luis, { daysAgo: 3, present: false });
    await mkAtt(orgId, acts.concierto1, 'Concierto de Jazz', null, { daysAgo: 3 });
    // Sinfónico: Luis.
    await mkAtt(orgId, acts.concierto2, 'Concierto Sinfónico', luis, { daysAgo: 10 });
    // Teatro: Ana.
    await mkAtt(orgId, acts.teatro, 'Obra de Teatro', ana, { daysAgo: 5 });
    await mkAtt(otherOrgId, foreign, 'Concierto Ajeno', eva, { daysAgo: 2 });

    app = await buildApp();
  });

  afterAll(async () => {
    await app?.close();
    for (const o of [orgId, otherOrgId]) {
      if (!o) continue;
      await db.deleteFrom('tenant_audit_log').where('organization_id', '=', o).execute();
      await db.deleteFrom('attendance').where('organization_id', '=', o).execute();
      await db.deleteFrom('activities').where('organization_id', '=', o).execute();
      await db.deleteFrom('users').where('organization_id', '=', o).execute();
      await db.deleteFrom('staff_members').where('organization_id', '=', o).execute();
      await db.deleteFrom('organizations').where('id', '=', o).execute();
    }
    await db?.destroy();
  });

  it('sin filtros: tres hojas, una fila de resumen por actividad y totales correctos', async () => {
    const { res, wb } = await book();
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(String(res.headers['content-disposition'])).toMatch(/registros-por-actividad_\d{4}-\d{2}-\d{2}\.xlsx/);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Resumen', 'Por actividad', 'Todos los registros']);

    const resumen = wb.getWorksheet('Resumen')!;
    // Más reciente primero: Jazz (3 d), Teatro (5 d), Sinfónico (10 d).
    expect([5, 6, 7].map((r) => resumen.getCell(r, 1).value)).toEqual(['Concierto de Jazz', 'Obra de Teatro', 'Concierto Sinfónico']);
    // Jazz: 2 con llegada (Ana + anónimo), 2 acompañantes, 4 personas, 1 reserva.
    expect([5, 6, 7, 8].map((c) => resumen.getCell(5, c).value)).toEqual([2, 2, 4, 1]);
    expect(resumen.getCell(5, 2).value).toBe('Concierto');
    const total = resumen.getCell(8, 7).value as { result: number };
    expect(total.result).toBe(6); // 4 + 1 + 1 personas

    const flat = wb.getWorksheet('Todos los registros')!;
    expect(flat.rowCount).toBe(1 + 5);
    const names = colValues(flat, 4);
    expect(names).toContain('Ana Pérez');
    expect(names).toContain('Anónimo');
    expect(names).not.toContain('Eva Ajena'); // otro tenant
    expect(colValues(flat, 9)).toContain('Reserva sin llegar');
  });

  it('type=concierto: solo las personas de los conciertos, agrupadas', async () => {
    const { wb } = await book('?type=concierto');
    const flat = wb.getWorksheet('Todos los registros')!;
    expect(flat.rowCount).toBe(1 + 4);
    expect(new Set(colValues(flat, 1).slice(1))).toEqual(new Set(['Concierto de Jazz', 'Concierto Sinfónico']));
    const blocks = colValues(wb.getWorksheet('Por actividad')!, 1).filter((v) => v.startsWith('Concierto'));
    expect(blocks).toHaveLength(2);
    expect(String(wb.getWorksheet('Resumen')!.getCell(2, 1).value)).toContain('Tipo: Concierto');
  });

  it('activityId y rango de fechas acotan igual que el listado', async () => {
    const one = await book(`?activityId=${acts.teatro}`);
    expect(one.wb.getWorksheet('Todos los registros')!.rowCount).toBe(1 + 1);
    const from = new Date(Date.now() - 4 * DAY).toISOString();
    const ranged = await book(`?dateFrom=${encodeURIComponent(from)}`);
    expect(ranged.wb.getWorksheet('Todos los registros')!.rowCount).toBe(1 + 3); // solo Jazz
  });

  it('contacto: owner/admin ven correo y teléfono; puerta no', async () => {
    const adm = (await book()).wb.getWorksheet('Todos los registros')!;
    expect(colValues(adm, 11)[0]).toBe('Correo');
    expect(colValues(adm, 11).some((v) => v.includes('@t.local'))).toBe(true);
    const pu = (await book('', tokens.puerta)).wb.getWorksheet('Todos los registros')!;
    expect(pu.columnCount).toBe(10);
    const all = JSON.stringify(pu.getSheetValues());
    expect(all).not.toContain('@t.local');
    expect(all).not.toContain('8095550000');
  });

  it('RBAC y validación: operator 403, sin sesión 401, tipo o fecha inválidos 400', async () => {
    expect((await get('/attendance/export.xlsx', tokens.operator)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/v2/attendance/export.xlsx', headers: { host } })).statusCode).toBe(401);
    expect((await get('/attendance/export.xlsx?type=fiesta')).statusCode).toBe(400);
    expect((await get('/attendance/export.xlsx?dateFrom=ayer')).statusCode).toBe(400);
  });

  it('sin resultados: libro válido y vacío (no 500)', async () => {
    const { wb } = await book('?type=cine');
    expect(wb.getWorksheet('Todos los registros')!.rowCount).toBe(1);
  });

  it('audita la generación sin PII', async () => {
    await book('?type=teatro');
    const row = await db.selectFrom('tenant_audit_log').select(['metadata', 'target_id'])
      .where('organization_id', '=', orgId).where('action', '=', 'report.generated')
      .orderBy('created_at', 'desc').executeTakeFirstOrThrow();
    expect(row.target_id).toBe('attendance-by-activity-records');
    const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
    expect(meta).toMatchObject({ format: 'xlsx', type: 'teatro', rows: 1, activities: 1 });
    expect(JSON.stringify(meta)).not.toContain('Ana');
  });

  it('GET /attendance?type= filtra el listado y su total', async () => {
    const res = await get('/attendance?type=concierto');
    expect(res.statusCode).toBe(200);
    const body = AttendanceListResponseSchema.parse(res.json());
    expect(body.total).toBe(4);
    expect(new Set(body.items.map((i) => i.activityName))).toEqual(new Set(['Concierto de Jazz', 'Concierto Sinfónico']));
    expect((await get('/attendance?type=fiesta')).statusCode).toBe(400);
  });
});
