import { Redis } from "@upstash/redis";

const kv = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});
import { google } from "googleapis";
import { generateBaseSchedule, redistributeChores } from "../lib/schedule.js";

const DEFAULTS = {
  names: ["Person 1", "Person 2", "Person 3", "Person 4", "Person 5"],
  cycleCount: 4,
  absences: {},
  startDate: null,
};

async function syncCalendar({ names, cycleCount, absences, startDate }) {
  const calendarId = process.env.GOOGLE_CALENDAR_ID;
  if (!calendarId || !process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || !process.env.GOOGLE_PRIVATE_KEY) {
    console.log("Calendar env vars not set — skipping sync");
    return;
  }

  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/calendar"],
  });

  const calendar = google.calendar({ version: "v3", auth });

  // Delete all existing rota events
  let pageToken;
  const toDelete = [];
  do {
    const res = await calendar.events.list({
      calendarId,
      privateExtendedProperty: "source=cleaningrota",
      maxResults: 2500,
      pageToken,
    });
    toDelete.push(...(res.data.items || []));
    pageToken = res.data.nextPageToken;
  } while (pageToken);

  await Promise.all(toDelete.map(e =>
    calendar.events.delete({ calendarId, eventId: e.id }).catch(() => {})
  ));

  // Build and insert new events
  const baseSchedule = generateBaseSchedule(names, cycleCount);
  const start = new Date(startDate);
  const formatDate = d => d.toISOString().split("T")[0];

  const insertions = [];
  baseSchedule.forEach((weekAssignments, weekIdx) => {
    const absentList = absences[String(weekIdx)] || [];
    const effective = absentList.length > 0
      ? (redistributeChores(weekAssignments, absentList, names)?.assignments ?? weekAssignments)
      : weekAssignments;

    const weekStart = new Date(start);
    weekStart.setDate(weekStart.getDate() + weekIdx * 7);
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 7);

    const cycleNumber = Math.floor(weekIdx / 5) + 1;
    const weekInCycle = (weekIdx % 5) + 1;

    names.forEach(name => {
      const area = effective[name];
      if (!area) return;
      insertions.push(calendar.events.insert({
        calendarId,
        resource: {
          summary: `${area} — ${name}`,
          description: `Cycle ${cycleNumber} · Week ${weekInCycle} of 5`,
          start: { date: formatDate(weekStart) },
          end: { date: formatDate(weekEnd) },
          extendedProperties: { private: { source: "cleaningrota" } },
        },
      }));
    });
  });

  await Promise.all(insertions);
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    const state = (await kv.get("rota")) ?? DEFAULTS;
    return res.status(200).json(state);
  }

  if (req.method === "POST") {
    const { names, cycleCount, absences, startDate } = req.body;
    await kv.set("rota", { names, cycleCount, absences, startDate });

    if (startDate) {
      syncCalendar({ names, cycleCount, absences, startDate }).catch(err =>
        console.error("Calendar sync error:", err)
      );
    }

    return res.status(200).json({ ok: true });
  }

  res.status(405).json({ error: "Method not allowed" });
}
