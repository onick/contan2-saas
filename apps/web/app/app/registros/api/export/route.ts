// GET /app/registros/api/export?q=&activityId=&type=&dateFrom=&dateTo= → api-v2
// /attendance/export.xlsx (Excel de registros agrupados por actividad). Relay
// binario con cookie + forwarding; api-v2 arbitra rol, tenant, cota y auditoría.
import { relayReport } from '../../../../../lib/api/reports-proxy';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  return relayReport(`/api/v2/attendance/export.xlsx${new URL(req.url).search}`);
}
