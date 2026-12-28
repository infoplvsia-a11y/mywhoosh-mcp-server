import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { getFitness, getWorkout, listWorkouts, TrainingPeaksAuthError, type TpWorkout } from './client.js';

const MAX_RANGE_DAYS = 90;
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const rangeShape = {
  start_date: dateSchema.describe('First day, YYYY-MM-DD (inclusive).'),
  end_date: dateSchema.describe(`Last day, YYYY-MM-DD (inclusive). Max ${MAX_RANGE_DAYS} days after start_date.`),
};

function checkRange(start: string, end: string): void {
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(s) || Number.isNaN(e)) throw new McpError(ErrorCode.InvalidParams, 'Invalid date.');
  if (e < s) throw new McpError(ErrorCode.InvalidParams, 'end_date must not be before start_date.');
  if ((e - s) / 86_400_000 > MAX_RANGE_DAYS) {
    throw new McpError(ErrorCode.InvalidParams, `Range too large: max ${MAX_RANGE_DAYS} days per call.`);
  }
}

const isCompleted = (w: TpWorkout) => w.completed === true || (w.totalTime ?? 0) > 0 || w.tssActual != null;
const isPlanned = (w: TpWorkout) =>
  w.totalTimePlanned != null || w.tssPlanned != null || w.distancePlanned != null || w.ifPlanned != null;

const compact = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ''));

function plannedSummary(w: TpWorkout) {
  return compact({
    workoutId: w.workoutId,
    date: w.workoutDay?.slice(0, 10),
    title: w.title,
    status: isCompleted(w) ? 'done' : 'pending',
    plannedDurationHours: w.totalTimePlanned,
    plannedDistanceMeters: w.distancePlanned,
    plannedTss: w.tssPlanned,
    plannedIf: w.ifPlanned,
    description: w.description,
    coachComments: w.coachComments,
  });
}

function completedSummary(w: TpWorkout) {
  return compact({
    workoutId: w.workoutId,
    date: w.workoutDay?.slice(0, 10),
    title: w.title,
    durationHours: w.totalTime,
    distanceMeters: w.distance,
    tss: w.tssActual,
    if: w.if,
    avgPower: w.powerAverage,
    normalizedPower: w.normalizedPowerActual,
    avgHeartRate: w.heartRateAverage,
    avgCadence: w.cadenceAverage,
    elevationGain: w.elevationGain,
    calories: w.calories,
    rpe: w.rpe,
    feeling: w.feeling,
    plannedTss: w.tssPlanned,
  });
}

const json = (data: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
});

// Auth failures become a clear, actionable tool error instead of a generic internal error.
async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof McpError) throw e;
    if (e instanceof TrainingPeaksAuthError) return { isError: true, content: [{ type: 'text', text: e.message }] };
    throw new McpError(ErrorCode.InternalError, e instanceof Error ? e.message : String(e));
  }
}

/**
 * Registers the read-only TrainingPeaks tools (prefix "tp_") on an MCP server.
 * `getCookie` is called per request so the secret is read from the runtime
 * (Worker env / process.env) and never stored by this module.
 */
export function registerTrainingPeaksTools(server: McpServer, getCookie: () => string | undefined): void {
  server.tool(
    'tp_get_planned_workouts',
    'TrainingPeaks: workouts PLANNED (scheduled by you or your coach) between two dates, with planned duration, distance, TSS, IF, description and a status of "done" or "pending". Read-only. Max 90 days per call.',
    rangeShape,
    ({ start_date, end_date }) =>
      guarded(async () => {
        checkRange(start_date, end_date);
        const all = await listWorkouts(getCookie(), start_date, end_date);
        const planned = all.filter(isPlanned).map(plannedSummary);
        return json({ count: planned.length, workouts: planned });
      })
  );

  server.tool(
    'tp_get_completed_workouts',
    'TrainingPeaks: workouts COMPLETED between two dates, with actual duration, distance, TSS, IF, power, heart rate, cadence, RPE. Read-only. Max 90 days per call. Use tp_get_workout for full detail.',
    rangeShape,
    ({ start_date, end_date }) =>
      guarded(async () => {
        checkRange(start_date, end_date);
        const all = await listWorkouts(getCookie(), start_date, end_date);
        const done = all.filter(isCompleted).map(completedSummary);
        return json({ count: done.length, workouts: done });
      })
  );

  server.tool(
    'tp_get_workout',
    'TrainingPeaks: full detail of one workout by workoutId (from tp_get_planned_workouts or tp_get_completed_workouts), including description, comments and interval structure. Read-only.',
    { workout_id: z.number().int().positive().describe('TrainingPeaks workoutId.') },
    ({ workout_id }) =>
      guarded(async () => {
        const w = await getWorkout(getCookie(), workout_id);
        let structure = w.structure;
        if (typeof structure === 'string') {
          try {
            structure = JSON.parse(structure);
          } catch {
            /* keep the raw string */
          }
        }
        return json({ ...w, structure });
      })
  );

  server.tool(
    'tp_get_fitness',
    'TrainingPeaks: daily CTL (fitness), ATL (fatigue) and TSB (form = CTL - ATL) with the day\'s TSS, for a date range. Read-only. Max 90 days per call.',
    rangeShape,
    ({ start_date, end_date }) =>
      guarded(async () => {
        checkRange(start_date, end_date);
        const rows = await getFitness(getCookie(), start_date, end_date);
        const round = (n: number) => Math.round(n * 10) / 10;
        return json({
          count: rows.length,
          days: rows.map((r) => ({
            date: r.workoutDay?.slice(0, 10),
            tss: r.tssActual ?? 0,
            ctl: round(r.ctl),
            atl: round(r.atl),
            tsb: round(r.tsb),
          })),
        });
      })
  );
}
