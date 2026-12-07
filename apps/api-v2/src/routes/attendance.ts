import type { FastifyPluginAsync } from 'fastify';
import { getDb, sql, withTenant } from '@contan2/db';
import type { AttendanceListResponse, AttendanceListItem } from '@contan2/contracts';
import { AttendanceCompanionsUpdateRequestSchema } from '@contan2/contracts';
import { requireRole, requireTenantStaff } from '../guard.js';
import { PADRON_READ_ROLES, REPORT_EXPORT_ROLES, REPORT_CONTACT_ROLES } from '../rbac-roles.js';
import { ACTIVITY_TYPES } from '@contan2/contracts';
import { writeReportAudit } from '../services/report-audit.js';
import { TYPE_LABELS } from '../services/reports/labels.js';
import { fmtDateTz } from '../services/reports/fmt.js';
import {
  ATTENDANCE_EXPORT_CAP, loadAttendanceForExport, groupByActivity,
  buildAttendanceExportWorkbook, attendanceExportFilename,
} from '../services/reports/attendance-export.js';
import { createRateLimiter, endpointPrefix } from '../rate-limit.js';
import { parsePage, parseSearch, likeContains, parseIsoDate } from '../query.js';

// GET /api/v2/attendance?limit=&offset=&q=&activityId=&dateFrom=&dateTo= ·
// registros tenant-scoped con datos del visitante por LEFT JOIN (null si anónimo).
// Búsqueda por userCode/nombre/apellido/actividad; filtros por actividad y rango
// de fechas. Filtros + count + paginación SIEMPRE en SQL (nada en memoria).
const MANAGER_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);
const deleteLimiter = createRateLimiter({ max: 20, windowMs: 60_000, prefix: endpointPrefix('attendance-delete') });
const editLimiter = createRateLimiter({ max: 30, windowMs: 60_000, prefix: endpointPrefix('attendance-edit') });
// Export por staff (no por IP: la oficina sale por una sola IP), como los reportes.
const exportLimiter = createRateLimiter({ max: 20, windowMs: 60_000, prefix: endpointPrefix('attendance-export') });
const VALID_TYPES: ReadonlySet<string> = new Set(ACTIVITY_TYPES);
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// `type` opcional (enum de actividades). undefined = sin filtro; 'invalid' = 400.
function parseType(raw: unknown): string | undefined | 'invalid' {
  if (raw == null || raw === '') return undefined;
  return typeof raw === 'string' && VALID_TYPES.has(raw) ? raw : 'invalid';
}

export const attendanceRoute: FastifyPluginAsync = async (app) => {
  app.get('/attendance', async (req, reply) => {
    const db = getDb();
    const guard = requireRole(await requireTenantStaff(db, req), PADRON_READ_ROLES, 'No tienes permiso para ver los registros de asistencia.');
    if (!guard.ok) {
      reply.code(guard.status);
      return { error: guard.error };
    }
    const orgId = guard.ctx.org.id;
    return withTenant(db, orgId, async (db) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    const { limit, offset } = parsePage(query);

    const search = parseSearch(query.q);
    if (search.error) {
      reply.code(400);
      return { error: 'Parámetro de búsqueda inválido.' };
    }
    const pattern = search.q ? likeContains(search.q) : undefined;

    let activityId: string | undefined;
    if (query.activityId != null) {
      if (typeof query.activityId !== 'string' || query.activityId === '') {
        reply.code(400);
        return { error: 'activityId inválido.' };
      }
      activityId = query.activityId;
    }

    const type = parseType(query.type);
    if (type === 'invalid') {
      reply.code(400);
      return { error: 'Tipo de actividad inválido.' };
    }

    // status=all|checked_in|reserved (default all). Reserva = checked_in_at NULL
    // (hold de protocolo/RSVP); check-in = checked_in_at NOT NULL.
    let status: 'all' | 'checked_in' | 'reserved' = 'all';
    if (query.status != null) {
      if (query.status !== 'all' && query.status !== 'checked_in' && query.status !== 'reserved') {
        reply.code(400);
        return { error: 'status inválido (all | checked_in | reserved).' };
      }
      status = query.status;
    }

    const from = parseIsoDate(query.dateFrom);
    const to = parseIsoDate(query.dateTo);
    if (from === 'invalid' || to === 'invalid') {
      reply.code(400);
      return { error: 'Fecha inválida (usa ISO 8601).' };
    }
    if (from && to && from.getTime() > to.getTime()) {
      reply.code(400);
      return { error: 'dateFrom debe ser anterior o igual a dateTo.' };
    }

    // Filtros (tenant + actividad + rango + búsqueda) aplicados al listado Y al
    // count → `total` exacto. organizationId SIEMPRE del guard, nunca del cliente.
    // El LEFT JOIN a users es 1:1 (u.id = a.user_id) → no multiplica el count.
    const statusCond =
      status === 'checked_in' ? sql`a.checked_in_at is not null`
      : status === 'reserved' ? sql`a.checked_in_at is null`
      : sql`true`;
    // Fecha efectiva: llegada real si existe; si no, la de la reserva.
    const effAt = sql<Date>`coalesce(a.checked_in_at, a.registered_at)`;
    let rowsQ = db
      .selectFrom('attendance as a')
      .leftJoin('users as u', 'u.id', 'a.user_id')
      .select([
        'a.id', 'a.user_code', 'a.activity_id', 'a.activity_name',
        'a.anonymous', 'a.checked_in_at', 'a.registered_at',
        'a.companions_children', 'a.companions_adults',
        'u.first_name', 'u.last_name',
      ])
      .where('a.organization_id', '=', orgId);
    let countQ = db
      .selectFrom('attendance as a')
      .leftJoin('users as u', 'u.id', 'a.user_id')
      // UNA consulta: total/people respetan `status`; el desglose checkedIn/reserved
      // lo ignora (bajo los mismos demás filtros) con agregados `filter (where …)`.
      // PERSONAS = filas + acompañantes (los acompañantes no son filas propias).
      .select([
        sql<string>`count(*) filter (where ${statusCond})`.as('n'),
        sql<string>`count(*) filter (where ${statusCond}) + coalesce(sum(a.companions_children + a.companions_adults) filter (where ${statusCond}), 0)`.as('people'),
        sql<string>`count(*) filter (where a.checked_in_at is not null)`.as('checked_in'),
        sql<string>`count(*) filter (where a.checked_in_at is null)`.as('reserved'),
        sql<string>`count(*) filter (where a.checked_in_at is not null) + coalesce(sum(a.companions_children + a.companions_adults) filter (where a.checked_in_at is not null), 0)`.as('checked_in_people'),
        sql<string>`count(*) filter (where a.checked_in_at is null) + coalesce(sum(a.companions_children + a.companions_adults) filter (where a.checked_in_at is null), 0)`.as('reserved_people'),
      ])
      .where('a.organization_id', '=', orgId);
    if (activityId) {
      rowsQ = rowsQ.where('a.activity_id', '=', activityId);
      countQ = countQ.where('a.activity_id', '=', activityId);
    }
    if (type) {
      const ofType = sql<boolean>`exists (select 1 from activities act where act.id = a.activity_id and act.type = ${type})`;
      rowsQ = rowsQ.where(ofType);
      countQ = countQ.where(ofType);
    }
    if (status !== 'all') {
      rowsQ = rowsQ.where(statusCond as never);
    }
    if (from) {
      rowsQ = rowsQ.where(sql<boolean>`coalesce(a.checked_in_at, a.registered_at) >= ${from}`);
      countQ = countQ.where(sql<boolean>`coalesce(a.checked_in_at, a.registered_at) >= ${from}`);
    }
    if (to) {
      rowsQ = rowsQ.where(sql<boolean>`coalesce(a.checked_in_at, a.registered_at) <= ${to}`);
      countQ = countQ.where(sql<boolean>`coalesce(a.checked_in_at, a.registered_at) <= ${to}`);
    }
    if (pattern) {
      rowsQ = rowsQ.where((eb) =>
        eb.or([
          eb('a.user_code', 'ilike', pattern),
          eb('u.first_name', 'ilike', pattern),
          eb('u.last_name', 'ilike', pattern),
          eb('a.activity_name', 'ilike', pattern),
        ]),
      );
      countQ = countQ.where((eb) =>
        eb.or([
          eb('a.user_code', 'ilike', pattern),
          eb('u.first_name', 'ilike', pattern),
          eb('u.last_name', 'ilike', pattern),
          eb('a.activity_name', 'ilike', pattern),
        ]),
      );
    }

    const [rows, count] = await Promise.all([
      rowsQ
        .orderBy(effAt, 'desc')
        .orderBy('a.id', 'desc')
        .limit(limit)
        .offset(offset)
        .execute(),
      countQ.executeTakeFirstOrThrow(),
    ]);

    const items: AttendanceListItem[] = rows.map((r) => ({
      id: r.id,
      userCode: r.user_code,
      firstName: r.first_name,
      lastName: r.last_name,
      activityId: r.activity_id,
      activityName: r.activity_name,
      anonymous: r.anonymous,
      checkedInAt: r.checked_in_at ? r.checked_in_at.toISOString() : null,
      registeredAt: r.registered_at.toISOString(),
      companionsChildren: r.companions_children ?? 0,
      companionsAdults: r.companions_adults ?? 0,
    }));

    const body: AttendanceListResponse = {
      items,
      total: Number(count.n),
      people: Number(count.people),
      checkedIn: Number(count.checked_in),
      reserved: Number(count.reserved),
      checkedInPeople: Number(count.checked_in_people),
      reservedPeople: Number(count.reserved_people),
      limit,
      offset,
    };
    return body;
    });
  });

  // GET /api/v2/attendance/export.xlsx?q=&activityId=&type=&dateFrom=&dateTo= ·
  // Excel de registros AGRUPADOS POR ACTIVIDAD con los mismos filtros que el
  // listado (lo que se ve es lo que se baja). REPORT_EXPORT_ROLES; correo y
  // teléfono solo REPORT_CONTACT_ROLES. Rate-limit por staff + auditoría sin PII.
  // Sobre la cota → 400 pidiendo acotar (nunca truncado silencioso).
  app.get('/attendance/export.xlsx', async (req, reply) => {
    const db = getDb();
    const guard = requireRole(await requireTenantStaff(db, req), REPORT_EXPORT_ROLES, 'No tienes permiso para exportar los registros.');
    if (!guard.ok) {
      reply.code(guard.status);
      return { error: guard.error };
    }
    const { org, staff } = guard.ctx;
    if ((await exportLimiter.hit(`${org.id}:${staff.id}`)).limited) {
      reply.code(429);
      return { error: 'Demasiadas exportaciones seguidas. Espera un momento.' };
    }
    return withTenant(db, org.id, async (db) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    const search = parseSearch(query.q);
    if (search.error) { reply.code(400); return { error: 'Parámetro de búsqueda inválido.' }; }
    let activityId: string | undefined;
    if (query.activityId != null && query.activityId !== '') {
      if (typeof query.activityId !== 'string') { reply.code(400); return { error: 'activityId inválido.' }; }
      activityId = query.activityId;
    }
    const type = parseType(query.type);
    if (type === 'invalid') { reply.code(400); return { error: 'Tipo de actividad inválido.' }; }
    const from = parseIsoDate(query.dateFrom);
    const to = parseIsoDate(query.dateTo);
    if (from === 'invalid' || to === 'invalid') { reply.code(400); return { error: 'Fecha inválida (usa ISO 8601).' }; }
    if (from && to && from.getTime() > to.getTime()) { reply.code(400); return { error: 'dateFrom debe ser anterior o igual a dateTo.' }; }

    const { rows, total } = await loadAttendanceForExport(db, org.id, {
      pattern: search.q ? likeContains(search.q) : undefined,
      activityId, type, from: from ?? undefined, to: to ?? undefined,
    });
    if (total > ATTENDANCE_EXPORT_CAP) {
      reply.code(400);
      return { error: `Son ${total.toLocaleString('en-US')} registros y el máximo por archivo es ${ATTENDANCE_EXPORT_CAP.toLocaleString('en-US')}. Acota por fechas, tipo o actividad.` };
    }
    const groups = groupByActivity(rows);
    const includeContact = REPORT_CONTACT_ROLES.has(staff.role);

    await writeReportAudit(db, {
      orgId: org.id,
      staff: { id: staff.id, email: staff.email, role: staff.role },
      report: 'attendance-by-activity-records',
      format: 'xlsx',
      meta: {
        rows: rows.length, activities: groups.length, contact: includeContact,
        activityId: activityId ?? null, type: type ?? null, search: Boolean(search.q),
        from: from ? from.toISOString() : null, to: to ? to.toISOString() : null,
      },
      ip: req.ip, ua: (req.headers['user-agent'] as string | undefined) ?? null,
    });

    const day = (d: Date) => fmtDateTz(d, { day: '2-digit', month: '2-digit', year: 'numeric' });
    const parts: string[] = [];
    if (activityId && groups[0]) parts.push(`Actividad: ${groups[0].name}`);
    if (type) parts.push(`Tipo: ${TYPE_LABELS[type] ?? type}`);
    if (from && to) parts.push(`Del ${day(from)} al ${day(to)}`);
    else if (from) parts.push(`Desde el ${day(from)}`);
    else if (to) parts.push(`Hasta el ${day(to)}`);
    if (search.q) parts.push('Con búsqueda aplicada');
    const filtersLabel = parts.length ? parts.join(' · ') : 'Todos los registros';

    const wb = buildAttendanceExportWorkbook(
      { name: org.name, primaryColor: org.primaryColor ?? null },
      { filtersLabel, includeContact },
      groups,
    );
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    reply.header('content-type', XLSX_MIME);
    reply.header('content-disposition', `attachment; filename="${attendanceExportFilename()}"`);
    reply.header('cache-control', 'no-store');
    return reply.send(buf);
    });
  });

  // DELETE /api/v2/attendance/:id · quita una asistencia (paridad v1, mejorada):
  // owner/admin; borra la fila (org-scoped) y DEVUELVE el cupo por partySize
  // (1 + niños acompañantes — v1 siempre devolvía 1), con piso en 0. La visita
  // histórica del usuario (visit_count) NO se descuenta (paridad v1). Audit.
  app.delete('/attendance/:id', async (req, reply) => {
    const db = getDb();
    const guard = await requireTenantStaff(db, req);
    if (!guard.ok) { reply.code(guard.status); return { error: guard.error }; }
    if (!MANAGER_ROLES.has(guard.ctx.staff.role)) {
      reply.code(403); return { error: 'No tienes permiso para quitar asistencias.' };
    }
    if ((await deleteLimiter.hit(`${guard.ctx.org.id}:${req.ip}`)).limited) {
      reply.code(429); return { error: 'Demasiadas operaciones seguidas. Espera un momento.' };
    }
    const orgId = guard.ctx.org.id;
    return withTenant(db, orgId, async (db) => {
    const id = (req.params as { id: string }).id;

    const removed = await withTenant(db, orgId, async (tx) => {
      const att = await tx.deleteFrom('attendance')
        .where('organization_id', '=', guard.ctx.org.id)
        .where('id', '=', id)
        .returning(['activity_id', 'companions_children', 'companions_adults', 'user_code'])
        .executeTakeFirst();
      if (!att) return null;
      const partySize = 1 + (att.companions_children ?? 0) + (att.companions_adults ?? 0);
      await tx.updateTable('activities')
        .set(() => ({ enrolled_count: sql<number>`greatest(0, enrolled_count - ${partySize})` }))
        .where('organization_id', '=', guard.ctx.org.id)
        .where('id', '=', att.activity_id)
        .execute();
      await tx.insertInto('tenant_audit_log').values({
        organization_id: guard.ctx.org.id,
        actor_staff_id: guard.ctx.staff.id,
        actor_email_masked: null,
        actor_role: guard.ctx.staff.role,
        action: 'attendance.deleted',
        target_type: 'attendance',
        target_id: id,
        target_label: att.user_code,
        metadata: JSON.stringify({ activityId: att.activity_id, partySize }),
      }).execute();
      return att;
    });
    if (!removed) { reply.code(404); return { error: 'Registro no encontrado.' }; }
    reply.code(204);
    return null;
    });
  });

  // PATCH /api/v2/attendance/:id · corregir acompañantes de una asistencia ya
  // registrada (owner/admin). Ajusta enrolled_count por la diferencia de party y
  // valida capacidad al aumentar. Auditado. Cierra el hueco de "puse mal los
  // acompañantes" sin tener que borrar + re-escanear.
  app.patch('/attendance/:id', async (req, reply) => {
    const db = getDb();
    const guard = await requireTenantStaff(db, req);
    if (!guard.ok) { reply.code(guard.status); return { error: guard.error }; }
    if (!MANAGER_ROLES.has(guard.ctx.staff.role)) {
      reply.code(403); return { error: 'No tienes permiso para editar asistencias.' };
    }
    if ((await editLimiter.hit(`${guard.ctx.org.id}:${req.ip}`)).limited) {
      reply.code(429); return { error: 'Demasiadas operaciones seguidas. Espera un momento.' };
    }
    const parsed = AttendanceCompanionsUpdateRequestSchema.safeParse(req.body);
    if (!parsed.success) { reply.code(400); return { error: 'Body inválido: companionsChildren/companionsAdults (0..20).' }; }
    const orgId = guard.ctx.org.id;
    return withTenant(db, orgId, async (db) => {
    const id = (req.params as { id: string }).id;

    const outcome = await withTenant(db, orgId, async (tx) => {
      const att = await tx.selectFrom('attendance')
        .select(['activity_id', 'companions_children', 'companions_adults', 'user_code'])
        .where('organization_id', '=', orgId).where('id', '=', id)
        .executeTakeFirst();
      if (!att) return { code: 404 as const };

      const newChildren = parsed.data.companionsChildren ?? att.companions_children;
      const newAdults = parsed.data.companionsAdults ?? att.companions_adults;
      const delta = (newChildren + newAdults) - (att.companions_children + att.companions_adults);
      if (delta === 0) return { code: 200 as const }; // sin cambios

      if (delta > 0) {
        const act = await tx.selectFrom('activities').select(['capacity', 'enrolled_count'])
          .where('organization_id', '=', orgId).where('id', '=', att.activity_id).executeTakeFirst();
        if (act && act.enrolled_count + delta > act.capacity) return { code: 409 as const };
      }

      await tx.updateTable('attendance')
        .set({ companions_children: newChildren, companions_adults: newAdults })
        .where('organization_id', '=', orgId).where('id', '=', id).execute();
      await tx.updateTable('activities')
        .set(() => ({ enrolled_count: sql<number>`greatest(0, enrolled_count + ${delta})` }))
        .where('organization_id', '=', orgId).where('id', '=', att.activity_id).execute();
      await tx.insertInto('tenant_audit_log').values({
        organization_id: orgId,
        actor_staff_id: guard.ctx.staff.id,
        actor_email_masked: null,
        actor_role: guard.ctx.staff.role,
        action: 'attendance.companions_edited',
        target_type: 'attendance',
        target_id: id,
        target_label: att.user_code,
        metadata: JSON.stringify({
          activityId: att.activity_id,
          from: { children: att.companions_children, adults: att.companions_adults },
          to: { children: newChildren, adults: newAdults },
        }),
      }).execute();
      return { code: 200 as const };
    });

    if (outcome.code === 404) { reply.code(404); return { error: 'Registro no encontrado.' }; }
    if (outcome.code === 409) { reply.code(409); return { error: 'No hay cupo suficiente para agregar acompañantes.' }; }
    reply.code(200);
    return { ok: true };
    });
  });
};
