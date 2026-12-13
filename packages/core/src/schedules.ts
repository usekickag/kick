import { randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import type { Db } from "./database.ts";
import { addMessage, agentConversation, enqueue, setRunState } from "./chat.ts";
import type { Run } from "./chat.ts";
import { personalAgentId } from "./database.ts";
import { HttpError } from "./http.ts";
import { getSkill } from "./knowledge.ts";

export const taskFields = z.object({
  title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(16_000),
  cadence: z.enum(["once", "interval", "daily", "weekdays", "weekly"]),
  date: z.iso.date().optional(),
  time: z.iso.time({ precision: -1 }).optional(),
  zone: z.string().trim().min(1).max(100).optional(),
  afterMinutes: z.number().int().min(0).max(5_256_000).optional(),
  everyMinutes: z.number().int().min(1).max(525_600).optional(),
  mode: z.enum(["report", "watch", "goal", "heartbeat"]).optional(),
  allowVirtual: z.boolean().optional().describe("Heartbeat only. Enable Virtual only on the user's explicit request. Default off."),
  notify: z.enum(["always", "changes", "completion"]).optional(),
  maxRuns: z.number().int().positive().max(1_000_000).nullable().optional(),
  until: z.iso.datetime({ offset: true }).nullable().optional(),
});
type Fields = z.infer<typeof taskFields>;
export type Schedule = {
  id: string;
  conversation_id: string;
  title: string;
  prompt: string;
  skill_id: string | null;
  cadence: Fields["cadence"];
  mode: NonNullable<Fields["mode"]>;
  heartbeat_virtual: number;
  notify: NonNullable<Fields["notify"]>;
  interval_minutes: number | null;
  max_runs: number | null;
  end_at: number | null;
  checkpoint: string | null;
  last_key: string | null;
  source_run_id: string | null;
  failures: number;
  zone: string;
  hour: number;
  minute: number;
  next_at: number | null;
  status: "active" | "paused" | "canceled" | "finished";
};

function wallTime(date: Temporal.PlainDate, zone: string, hour: number, minute: number) {
  return date.toZonedDateTime({ timeZone: zone, plainTime: { hour, minute } }).epochMilliseconds;
}

function nextTime(schedule: Schedule, due: number) {
  if (schedule.cadence === "once") return null;
  if (schedule.cadence === "interval") return due + schedule.interval_minutes! * 60_000;
  const date = Temporal.Instant.fromEpochMilliseconds(due).toZonedDateTimeISO(schedule.zone).toPlainDate();
  let next = date.add({ days: schedule.cadence === "weekly" ? 7 : 1 });
  while (schedule.cadence === "weekdays" && next.dayOfWeek > 5) next = next.add({ days: 1 });
  return wallTime(next, schedule.zone, schedule.hour, schedule.minute);
}

export function taskZone() {
  return process.env.KICK_TIME_ZONE?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function timing(input: Fields, now: number) {
  const zone = input.zone ?? taskZone();
  const interval = input.cadence === "interval";
  if (interval !== (input.everyMinutes !== undefined)) throw new HttpError(400, "Only interval tasks require everyMinutes.");
  if (input.afterMinutes !== undefined && (input.date || input.time || !(interval || input.cadence === "once"))) {
    throw new HttpError(400, "Use afterMinutes only for relative one-time or interval tasks.");
  }
  try {
    const local = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone);
    if (!input.time) {
      if (input.date || (!interval && input.afterMinutes === undefined)) throw new HttpError(400, "Specify a time or delay.");
      const first = now + (input.afterMinutes ?? input.everyMinutes!) * 60_000;
      const start = Temporal.Instant.fromEpochMilliseconds(first).toZonedDateTimeISO(zone);
      return { zone, first, hour: start.hour, minute: start.minute };
    }
    const { hour, minute } = Temporal.PlainTime.from(input.time);
    let date = input.date ? Temporal.PlainDate.from(input.date) : local.toPlainDate();
    if (!input.date && wallTime(date, zone, hour, minute) <= now) date = date.add({ days: 1 });
    while (input.cadence === "weekdays" && date.dayOfWeek > 5) date = date.add({ days: 1 });
    const first = wallTime(date, zone, hour, minute);
    if (first <= now) throw new HttpError(400, "The schedule must start in the future");
    return { zone, first, hour, minute };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid local date, time, or time zone");
  }
}

export function newSchedule(db: Db, input: Fields & { skillId?: string; agentId?: string }, source?: Run) {
  if (input.mode === "heartbeat") {
    if (input.skillId) throw new HttpError(400, "Heartbeats cannot run skills.");
    checkHeartbeat(input.cadence, input.notify);
  } else if (input.allowVirtual !== undefined) {
    throw new HttpError(400, "allowVirtual is only configurable for a heartbeat.");
  }
  if (input.skillId) getSkill(db, input.skillId);
  const { zone, hour, minute, first } = timing(input, db.clock());
  const end = input.until ? Date.parse(input.until) : null;
  if (end !== null && end < first) throw new HttpError(400, "The deadline precedes the first run.");
  return db.transaction(() => {
    const id = randomUUID();
    const room = source?.conversation_id ?? agentConversation(db, input.agentId ?? personalAgentId).id;
    const mode = input.mode ?? "report";
    if (mode === "heartbeat" && db.get(`SELECT 1 FROM schedules WHERE conversation_id = ?
      AND mode = 'heartbeat' AND status IN ('active', 'paused')`, room)) {
      throw new HttpError(409, "This agent already has a heartbeat. Update or resume it instead.");
    }
    db.run(`INSERT INTO schedules(id, conversation_id, title, prompt, skill_id, cadence, zone,
      hour, minute, next_at, status, created_at, mode, interval_minutes, notify, max_runs, end_at, source_run_id, heartbeat_virtual)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, room, input.title, input.prompt, input.skillId ?? null, input.cadence, zone,
      hour, minute, first, db.clock(), mode, input.everyMinutes ?? null,
      input.notify ?? (mode === "report" ? "always" : "changes"), input.maxRuns ?? null, end, source?.id ?? null,
      Number(input.allowVirtual ?? false));
    db.event(room, source?.id ?? null, "schedule.created", { scheduleId: id });
    return getSchedule(db, id);
  });
}

function checkHeartbeat(cadence: Schedule["cadence"], notify?: Schedule["notify"]) {
  if (cadence !== "interval" || (notify && notify !== "changes")) {
    throw new HttpError(400, "Heartbeats use interval cadence and notify only on changes.");
  }
}

// Give the conversation priority, including when a user returns during a check.
export function heartbeatBusy(db: Db, room: string, heartbeat?: Run) {
  return Boolean(db.get(`SELECT 1 FROM runs WHERE conversation_id = ? AND origin <> 'schedule'
    AND (status IN ('queued','running','waiting') OR finished_at > ?
      OR rowid > (SELECT rowid FROM runs WHERE id = ?)) LIMIT 1`, room, db.clock() - 60_000, heartbeat?.id ?? null));
}

export function getSchedule(db: Db, id: string) {
  const schedule = db.get<Schedule>("SELECT * FROM schedules WHERE id = ?", id);
  if (!schedule) throw new HttpError(404, "Schedule not found");
  return schedule;
}

function nextAfter(item: Schedule, due: number, now: number) {
  if (item.cadence === "interval") {
    const period = item.interval_minutes! * 60_000;
    return due + (Math.floor((now - due) / period) + 1) * period;
  }
  let next = nextTime(item, due);
  while (next !== null && next <= now) next = nextTime(item, next);
  return next;
}

function skipMissed(db: Db, item: Schedule, due: number, now: number) {
  // Coalesce downtime, even for minute loops that were paused for months.
  db.run("INSERT OR IGNORE INTO occurrences VALUES (?, ?, NULL, 'missed')", item.id, due);
  db.event(item.conversation_id, null, "schedule.missed", { scheduleId: item.id, due });
  return nextAfter(item, due, now);
}

function stopPending(db: Db, id: string) {
  const runs = db.all<Run>(`SELECT r.* FROM occurrences o JOIN runs r ON r.id = o.run_id
    WHERE o.schedule_id = ? AND r.status IN ('queued','running','waiting')`, id);
  for (const run of runs) {
    if (run.status === "queued") setRunState(db, run, "stopped");
    else db.run("UPDATE runs SET stop_requested = 1 WHERE id = ?", run.id);
  }
}

function attempts(db: Db, id: string) {
  return db.get<{ n: number }>("SELECT count(run_id) AS n FROM occurrences WHERE schedule_id = ?", id)!.n;
}

export function lastCheck(db: Db, task: Schedule) {
  return task.next_at === null || (task.max_runs !== null && attempts(db, task.id) >= task.max_runs)
    || (task.end_at !== null && task.next_at > task.end_at);
}

export function editSchedule(db: Db, id: string, patch: Partial<Fields> & { status?: "active" | "paused" | "canceled" }) {
  return db.transaction(() => {
    const item = getSchedule(db, id);
    if (item.status === "canceled" || item.status === "finished") throw new HttpError(409, "Schedule has ended");
    const status = patch.status ?? item.status;
    const now = db.clock();
    const cadence = patch.cadence ?? item.cadence;
    if (patch.mode && patch.mode !== item.mode && (item.mode === "heartbeat" || patch.mode === "heartbeat")) {
      throw new HttpError(400, "Create a separate task instead of changing the heartbeat mode.");
    }
    if (item.mode === "heartbeat") checkHeartbeat(cadence, patch.notify);
    else if (patch.allowVirtual !== undefined) throw new HttpError(400, "allowVirtual is only configurable for a heartbeat.");
    const heartbeatVirtual = Number(patch.allowVirtual ?? item.heartbeat_virtual);
    if (patch.everyMinutes !== undefined && cadence !== "interval") throw new HttpError(400, "Use interval cadence for everyMinutes.");
    const interval = cadence === "interval" ? patch.everyMinutes ?? item.interval_minutes ?? undefined : undefined;
    const end = patch.until === undefined ? item.end_at : patch.until ? Date.parse(patch.until) : null;
    const max = patch.maxRuns === undefined ? item.max_runs : patch.maxRuns;
    let { next_at: next, zone, hour, minute } = item;
    if (patch.cadence || patch.date || patch.time || patch.zone || patch.everyMinutes || patch.afterMinutes !== undefined) {
      const wall = cadence !== "interval" && patch.afterMinutes === undefined;
      const time = patch.time ?? (wall ? new Temporal.PlainTime(hour, minute).toString({ smallestUnit: "minute" }) : undefined);
      const preserveDay = cadence === item.cadence && (cadence === "weekly" || cadence === "once") && wall;
      const date = patch.date ?? (preserveDay && next !== null && next > now
        ? Temporal.Instant.fromEpochMilliseconds(next).toZonedDateTimeISO(zone).toPlainDate().toString() : undefined);
      const updated = timing({ title: item.title, prompt: item.prompt, ...patch, date, cadence,
        everyMinutes: interval, zone: patch.zone ?? zone, time }, now);
      ({ first: next, zone, hour, minute } = updated);
    } else if (status === "active" && (item.status === "paused" || (next === null && (patch.prompt || patch.mode)))) {
      if (next === null || (cadence === "once" && next < now)) next = now;
      else if (next < now) next = skipMissed(db, item, next, now - 1);
    }
    if (status === "active" && end !== null && end < (next ?? now)) throw new HttpError(409, "Extend the task deadline first.");
    if (status === "active" && max && attempts(db, id) >= max) throw new HttpError(409, "Increase the run limit first.");
    if (status === "active" && next !== null && db.get(
      "SELECT 1 FROM occurrences WHERE schedule_id = ? AND due_at = ?", id, next,
    )) next++;
    if (status === "canceled") next = null;
    if (status !== "active" || patch.prompt || patch.mode || heartbeatVirtual !== item.heartbeat_virtual) stopPending(db, id);
    db.run(`UPDATE schedules SET title=?, prompt=?, cadence=?, zone=?, hour=?, minute=?, next_at=?, status=?,
      mode=?, interval_minutes=?, notify=?, max_runs=?, end_at=?, failures=0, last_key=?, heartbeat_virtual=? WHERE id=?`,
      patch.title ?? item.title, patch.prompt ?? item.prompt, cadence, zone, hour, minute, next, status,
      patch.mode ?? item.mode, interval ?? null, patch.notify ?? item.notify, max, end,
      patch.prompt || patch.mode ? null : item.last_key, heartbeatVirtual, id);
    db.event(item.conversation_id, null, "schedule.updated", { scheduleId: id, status });
    return getSchedule(db, id);
  });
}

export function setSchedule(db: Db, id: string, status: "active" | "paused" | "canceled") {
  return editSchedule(db, id, { status });
}

export function scheduleHistory(db: Db, id: string) {
  getSchedule(db, id);
  return db.all(`SELECT o.schedule_id, o.due_at, o.run_id, coalesce(r.status, o.status) AS status,
    r.finished_at, r.error, json_extract(e.data,'$.checkpoint') AS checkpoint, json_extract(e.data,'$.outcome') AS outcome
    FROM occurrences o LEFT JOIN runs r ON r.id = o.run_id
    LEFT JOIN events e ON e.run_id = r.id AND e.type = 'schedule.progress'
    WHERE o.schedule_id = ? ORDER BY due_at DESC LIMIT 100`, id);
}

export function dispatchDue(db: Db, recovered = false) {
  const now = db.clock();
  if (!db.get("SELECT 1 FROM schedules WHERE status = 'active' AND next_at <= ?", now)) return;
  db.transaction(() => {
    const due = db.all<Schedule>("SELECT * FROM schedules WHERE status = 'active' AND next_at <= ? ORDER BY next_at", now);
    for (const item of due) {
      const time = item.next_at!;
      const live = db.get<{ stop_requested: number }>(`SELECT r.stop_requested FROM occurrences o JOIN runs r ON r.id = o.run_id
        WHERE o.schedule_id = ? AND r.status IN ('queued','running','waiting') LIMIT 1`, item.id);
      if (live) {
        if (!live.stop_requested && item.cadence !== "once") {
          db.run("UPDATE schedules SET next_at = ? WHERE id = ?", nextAfter(item, time, now), item.id);
        }
        continue;
      }
      if ((item.end_at !== null && now > item.end_at) || (item.max_runs && attempts(db, item.id) >= item.max_runs)) {
        db.run("UPDATE schedules SET next_at = NULL, status = 'finished' WHERE id = ?", item.id);
        continue;
      }
      if (item.mode === "heartbeat" && heartbeatBusy(db, item.conversation_id)) {
        db.run("UPDATE schedules SET next_at = ? WHERE id = ?", now + 60_000, item.id);
        continue;
      }
      if (recovered && !item.source_run_id && item.mode === "report" && item.cadence !== "interval") {
        const next = skipMissed(db, item, time, now);
        db.run("UPDATE schedules SET next_at = ?, status = ? WHERE id = ?", next, next === null ? "finished" : "active", item.id);
        continue;
      }
      const next = nextAfter(item, time, now);
      if (!db.get("SELECT 1 FROM occurrences WHERE schedule_id = ? AND due_at = ?", item.id, time)) {
        const run = enqueue(db, item.conversation_id, item.prompt, "schedule", item.skill_id);
        db.run("INSERT INTO occurrences VALUES (?, ?, ?, 'queued')", item.id, time, run.id);
        db.event(item.conversation_id, run.id, "schedule.dispatched", { scheduleId: item.id, due: time });
        if (item.source_run_id) {
          db.run(`INSERT INTO telegram_run_routes(bot, run_id, chat, thread, cursor)
            SELECT bot, ?, chat, thread, 0 FROM telegram_run_routes WHERE run_id = ?`, run.id, item.source_run_id);
        }
      }
      db.run("UPDATE schedules SET next_at = ? WHERE id = ?", next, item.id);
    }
  });
}

export function taskForRun(db: Db, run: Run) {
  return db.get<Schedule>(`SELECT s.* FROM occurrences o JOIN schedules s ON s.id = o.schedule_id
    WHERE o.run_id = ? AND s.conversation_id = ?`, run.id, run.conversation_id);
}

export const taskResult = z.object({
  outcome: z.enum(["quiet", "update", "complete", "blocked"]),
  checkpoint: z.string().trim().min(1).max(4000).describe("Progress, evidence, remaining work and next step. Never include secrets."),
  message: z.string().trim().min(1).max(16_000).optional().describe("User-facing update, final result or a specific blocker."),
  changeKey: z.string().trim().min(1).max(500).optional().describe("Stable value identifying the monitored state, without check timestamps."),
});

export const heartbeatResult = taskResult.extend({
  outcome: z.enum(["quiet", "update"]),
  checkpoint: z.string().trim().min(1).max(600),
});

export function finishTask(db: Db, run: Run, result: z.infer<typeof taskResult>) {
  db.transaction(() => {
    const task = taskForRun(db, run)!;
    if (task.status !== "active" || db.get("SELECT 1 FROM runs WHERE id = ? AND stop_requested = 1", run.id)) {
      setRunState(db, run, "stopped");
      return;
    }
    const heartbeat = task.mode === "heartbeat";
    if (heartbeat) {
      heartbeatResult.parse(result);
      if (result.outcome === "update" && !result.changeKey) throw new HttpError(502, "Heartbeat update missing a change key.");
      if (heartbeatBusy(db, task.conversation_id, run)) {
        setRunState(db, run, "stopped");
        return;
      }
    }
    const { outcome, checkpoint, message, changeKey } = result;
    const blocked = outcome === "blocked";
    const last = lastCheck(db, task);
    const finished = outcome === "complete" || last;
    const status = blocked ? "paused" : finished ? "finished" : "active";
    // Quiet beats must not forget the last alert and send it again next time.
    const key = heartbeat && outcome === "quiet" ? null : changeKey ?? message ?? null;
    const changed = key !== task.last_key;
    const notify = blocked || outcome === "complete" || (outcome === "update" &&
      (task.notify === "always" || (task.notify === "changes" && changed) || (task.notify === "completion" && last)));
    if (notify && !message) throw new HttpError(502, "The task did not return a user-facing result.");
    db.run(`UPDATE schedules SET checkpoint=?, last_key=?, failures=0, status=?,
      next_at=CASE WHEN ? = 'finished' THEN NULL ELSE next_at END WHERE id=?`,
      checkpoint, key ?? task.last_key, status, status, task.id);
    db.event(run.conversation_id, run.id, "schedule.progress", { scheduleId: task.id, checkpoint, outcome, status, notify });
    if (notify && message) addMessage(db, run, "assistant", "result", message);
    setRunState(db, run, "completed");
  });
}

export function failTask(db: Db, run: Run, error: string, stopped: boolean) {
  db.transaction(() => {
    const task = taskForRun(db, run);
    if (!task || task.status !== "active" || stopped || db.get("SELECT 1 FROM runs WHERE id = ? AND stop_requested = 1", run.id)) {
      setRunState(db, run, "stopped");
      return;
    }
    const pause = task.mode === "goal" || lastCheck(db, task) || task.failures >= 2;
    db.run("UPDATE schedules SET failures=failures+1, status=? WHERE id=?", pause ? "paused" : "active", task.id);
    if (pause) addMessage(db, run, "assistant", "result", task.title + " paused. " + error);
    setRunState(db, run, "failed", error);
  });
}
