// La fecha de una actividad debe verse igual en TODAS las pantallas: en la zona
// del centro (America/Santo_Domingo), sin importar la zona del proceso. El
// contenedor de Next corre en UTC, así que estos tests fijan TZ=UTC antes de
// importar: una actividad de las 8:00 p. m. (00:00Z del día siguiente) NO puede
// saltar de día ni de hora.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => { process.env.TZ = 'UTC'; });

vi.mock('./api/client', () => {
  class ApiError extends Error {
    constructor(public status: number, message: string) { super(message); this.name = 'ApiError'; }
  }
  return { apiGet: vi.fn(), ApiError };
});

import { apiGet } from './api/client';
import { getActivitiesView } from './api/activities';
import { formatKioskDate } from './api/kiosko';
import { dayStartIso, dayEndIso } from './admin/list-params';
import { filterActivities, EMPTY_FILTERS } from './activities/filters';
import { fechaCorta, isoToZonedInput, zonedInputToIso, zonedDayStart } from './format';
import type { Activity } from './activities/demoData';

const apiGetMock = vi.mocked(apiGet);
beforeEach(() => apiGetMock.mockReset());

// 26-nov-2026 8:00 p. m. en Santo Domingo.
const EVENING = '2026-11-27T00:00:00.000Z';
// 26-nov-2026 2:00 p. m. en Santo Domingo.
const NOW = new Date('2026-11-26T18:00:00.000Z');
const norm = (s: string) => s.replace(/[  ]/g, ' ');

describe('con el proceso en UTC', () => {
  it('el proceso de test realmente está en UTC', () => {
    expect(new Date(EVENING).getHours()).toBe(0);
  });

  it('lista de Actividades: el día es el de Santo Domingo', async () => {
    apiGetMock.mockResolvedValue({
      total: 1,
      items: [{ id: 'a1', name: 'Concierto', type: 'Concierto', category: null, location: 'Sala', date: EVENING, capacity: 10, enrolledCount: 1, status: 'activa', imageUrl: null, imagePosY: null, audience: 'adultos' }],
    });
    const view = await getActivitiesView();
    expect(view!.activities[0]!.date).toBe('26 nov 2026');
  });

  it('kiosko/scanner: "Hoy" y la hora local, no "Mañana · 12:00 a. m."', () => {
    expect(norm(formatKioskDate(EVENING, NOW))).toBe('Hoy · 8:00 p. m.');
    expect(norm(formatKioskDate('2026-11-27T23:30:00.000Z', NOW))).toBe('Mañana · 7:30 p. m.');
    expect(norm(formatKioskDate('2026-12-05T00:00:00.000Z', NOW))).toBe('4 dic · 8:00 p. m.');
  });

  it('Registros: el filtro por día cubre el día de Santo Domingo completo', () => {
    expect(dayStartIso('2026-11-26')).toBe('2026-11-26T04:00:00.000Z');
    expect(dayEndIso('2026-11-26')).toBe('2026-11-27T03:59:59.999Z');
  });

  it('filtro Próximas/Pasadas: una actividad de esta noche es próxima; la de anoche, pasada', () => {
    const act = (id: string, startsAt: string): Activity => ({
      id, title: id, category: 'Cine', date: '', startsAt, location: 'CCB', status: 'live', statusLabel: 'Activa', registered: 0, capacity: 10, occupancyPct: 0,
    });
    const anoche = act('anoche', '2026-11-26T01:00:00.000Z'); // 25-nov 9:00 p. m. RD
    const hoy = act('hoy', EVENING);
    const prox = filterActivities([anoche, hoy], { ...EMPTY_FILTERS, date: 'proximas' }, NOW).map((a) => a.id);
    const pas = filterActivities([anoche, hoy], { ...EMPTY_FILTERS, date: 'pasadas' }, NOW).map((a) => a.id);
    expect(prox).toEqual(['hoy']);
    expect(pas).toEqual(['anoche']);
  });

  it('helpers de zona: fecha corta, input del formulario ida y vuelta, inicio del día', () => {
    expect(fechaCorta(EVENING)).toBe('26 nov 2026');
    expect(isoToZonedInput(EVENING)).toBe('2026-11-26T20:00');
    expect(zonedInputToIso('2026-11-26T20:00')).toBe(EVENING);
    expect(zonedInputToIso('')).toBeNull();
    expect(zonedInputToIso('nope')).toBeNull();
    expect(isoToZonedInput(null)).toBe('');
    expect(zonedDayStart(NOW).toISOString()).toBe('2026-11-26T04:00:00.000Z');
  });
});
