import { randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import type { Db } from "./database.ts";
import { agentConversation, enqueue } from "./chat.ts";
import { personalAgentId } from "./database.ts";
import { HttpError } from "./http.ts";
import { getSkill } from "./knowledge.ts";

type Cadence = "once" | "daily" | "weekly";
type Schedule = {
  id: string;
  conversation_id: string;
  title: string;
  prompt: string;
  skill_id: string | null;
  cadence: Cadence;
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
  const date = Temporal.Instant.fromEpochMilliseconds(due).toZonedDateTimeISO(schedule.zone).toPlainDate();
  const next = date.add({ days: schedule.cadence === "weekly" ? 7 : 1 });
  return wallTime(next, schedule.zone, schedule.hour, schedule.minute);
}

export function newSchedule(
  db: Db,
  input: {
    title: string;
    prompt: string;
    skillId?: string;
    agentId?: string;
    cadence: Cadence;
    date: string;
    time: string;
    zone: string;
  },
) {
  if (input.skillId) getSkill(db, input.skillId);
  let first: number;
  let localTime: Temporal.PlainTime;
  try {
    localTime = Temporal.PlainTime.from(input.time);
    first = wallTime(Temporal.PlainDate.from(input.date), input.zone, localTime.hour, localTime.minute);
  } catch {
    throw new HttpError(400, "Invalid local date, time, or time zone");
  }
  if (first <= db.clock()) throw new HttpError(400, "The schedule must start in the future");

  return db.transaction(() => {
    const id = randomUUID();
    const room = agentConversation(db, input.agentId ?? personalAgentId);
    db.run(
      `INSERT INTO schedules(id, conversation_id, title, prompt, skill_id, cadence, zone,
      hour, minute, next_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      id,
      room.id,
      input.title,
      input.prompt,
      input.skillId ?? null,
      input.cadence,
      input.zone,
      localTime.hour,
      localTime.minute,
      first,
      db.clock(),
    );
    return getSchedule(db, id);
  });
}

export function getSchedule(db: Db, id: string) {
  const schedule = db.get<Schedule>("SELECT * FROM schedules WHERE id = ?", id);
  if (!schedule) throw new HttpError(404, "Schedule not found");
  return schedule;
}

function advance(db: Db, schedule: Schedule, due: number) {
  const next = nextTime(schedule, due);
  db.run(
    "UPDATE schedules SET next_at = ?, status = ? WHERE id = ?",
    next,
    next === null ? "finished" : "active",
    schedule.id,
  );
  schedule.next_at = next;
}

function recordMissed(db: Db, schedule: Schedule, due: number) {
  db.run("INSERT OR IGNORE INTO occurrences VALUES (?, ?, NULL, 'missed')", schedule.id, due);
  db.event(schedule.conversation_id, null, "schedule.missed", { scheduleId: schedule.id, due });
  advance(db, schedule, due);
}

export function setSchedule(db: Db, id: string, status: "active" | "paused" | "canceled") {
  return db.transaction(() => {
    const item = getSchedule(db, id);
    if (item.status === "canceled" || item.status === "finished") {
      throw new HttpError(409, "Schedule has ended");
    }
    db.run("UPDATE schedules SET status = ? WHERE id = ?", status, id);
    if (status === "active") {
      while (item.next_at !== null && item.next_at < db.clock()) recordMissed(db, item, item.next_at);
    }
    return getSchedule(db, id);
  });
}

export function scheduleHistory(db: Db, id: string) {
  getSchedule(db, id);
  return db.all(
    `SELECT o.schedule_id, o.due_at, o.run_id, coalesce(r.status, o.status) AS status
    FROM occurrences o LEFT JOIN runs r ON r.id = o.run_id
    WHERE o.schedule_id = ? ORDER BY due_at DESC LIMIT 100`,
    id,
  );
}

export function dispatchDue(db: Db, recovered = false) {
  const now = db.clock();
  db.transaction(() => {
    const due = db.all<Schedule>("SELECT * FROM schedules WHERE status = 'active' AND next_at <= ?", now);
    for (const schedule of due) {
      while (schedule.next_at !== null && schedule.next_at <= now) {
        const time = schedule.next_at;
        const live = db.get(
          `SELECT r.id FROM occurrences o JOIN runs r ON r.id = o.run_id
          WHERE o.schedule_id = ? AND r.status IN ('queued','running','waiting') LIMIT 1`,
          schedule.id,
        );
        if (recovered || live) {
          recordMissed(db, schedule, time);
          continue;
        }
        const already = db.get(
          "SELECT due_at FROM occurrences WHERE schedule_id = ? AND due_at = ?",
          schedule.id,
          time,
        );
        if (!already) {
          const run = enqueue(db, schedule.conversation_id, schedule.prompt, "schedule", schedule.skill_id);
          db.run("INSERT INTO occurrences VALUES (?, ?, ?, 'queued')", schedule.id, time, run.id);
          db.event(schedule.conversation_id, run.id, "schedule.dispatched", { scheduleId: schedule.id, due: time });
        }
        advance(db, schedule, time);
      }
    }
  });
}
