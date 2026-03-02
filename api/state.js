import { Redis } from "@upstash/redis";
import { google } from "googleapis";
import { generateBaseSchedule, redistributeChores } from "../lib/schedule.js";

const kv = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const DEFAULTS = {
  names: ["Person 1", "Person 2", "Person 3", "Person 4", "Person 5"],
  cycleCount: 4,
  absences: {},
  startDate: null,
};

// Format a UTC date as YYYY-MM-DD without timezone drift
function formatUTCDate(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Add days to a UTC date without timezone drift
function addDays(dateStr, days) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return formatUTCDate(d);
}

async function syncCalendar({ names, cycleCount, absences, startDate }) {
  // Prevent concurrent syncs from creating duplicate events
  const acquired = await kv.set("rota:sync-lock", "1", { nx: true, ex: 60 });
  if (!acquired) {
    console.log("Sync already in progress — skipping");
    return;
  }

  try {
    await doSync({ names, cycleCount, absences, startDate });
  } finally {
    await kv.del("rota:sync-lock");
  }
}

function makeCalendarClient() {
  const calendarId = process.env.GOOGLE_CALENDAR_ID;
  if (!calendarId || !process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || !process.env.GOOGLE_PRIVATE_KEY) return null;
  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/calendar"],
  });
  return { calendar: google.calendar({ version: "v3", auth }), calendarId };
}

async function deleteAllRotaEvents(calendar, calendarId) {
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
}

async function doSync({ names, cycleCount, absences, startDate }) {
  const client = makeCalendarClient();
  if (!client) {
    console.log("Calendar env vars not set — skipping sync");
    return;
  }
  const { calendar, calendarId } = client;

  // Delete all existing rota events
  await deleteAllRotaEvents(calendar, calendarId);

  // Build new events
  const baseSchedule = generateBaseSchedule(names, cycleCount);
  const eventsToCreate = [];

  baseSchedule.forEach((weekAssignments, weekIdx) => {
    const absentList = absences[String(weekIdx)] || [];
    const effective = absentList.length > 0
      ? (redistributeChores(weekAssignments, absentList, names)?.assignments ?? weekAssignments)
      : weekAssignments;

    const weekStartStr = addDays(startDate, weekIdx * 7);
    const weekEndStr = addDays(startDate, weekIdx * 7 + 7);
    const cycleNumber = Math.floor(weekIdx / 5) + 1;
    const weekInCycle = (weekIdx % 5) + 1;

    names.forEach(name => {
      const area = effective[name];
      // Skip absent and break people — only create events for cleaning duties
      if (!area || area === "🏠 Absent" || area === "🌴 Break") return;
      eventsToCreate.push({
        summary: `${area} — ${name}`,
        description: `Cycle ${cycleNumber} · Week ${weekInCycle} of 5`,
        start: { date: weekStartStr },
        end: { date: weekEndStr },
        extendedProperties: { private: { source: "cleaningrota" } },
      });
    });
  });

  // Insert in batches of 10 with a 150ms gap to stay within Google's rate limit
  // (~5–10 QPS). 8 batches × ~450ms each ≈ 3.6s — well within Vercel's 10s limit.
  const BATCH = 10;
  for (let i = 0; i < eventsToCreate.length; i += BATCH) {
    await Promise.all(
      eventsToCreate.slice(i, i + BATCH).map(resource =>
        calendar.events.insert({ calendarId, resource }).catch(err =>
          console.error("Event insert failed:", resource.summary, err?.message, err?.code, err?.status)
        )
      )
    );
    if (i + BATCH < eventsToCreate.length) {
      await new Promise(r => setTimeout(r, 150));
    }
  }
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
      try {
        await syncCalendar({ names, cycleCount, absences, startDate });
      } catch (err) {
        console.error("Calendar sync error:", err);
        return res.status(200).json({ ok: true, syncError: err.message });
      }
    }

    return res.status(200).json({ ok: true });
  }

  if (req.method === "DELETE") {
    await kv.del("rota");
    await kv.del("rota:sync-lock");
    const client = makeCalendarClient();
    if (client) {
      try {
        await deleteAllRotaEvents(client.calendar, client.calendarId);
      } catch (err) {
        console.error("Calendar clear error:", err);
      }
    }
    return res.status(200).json({ ok: true });
  }

  res.status(405).json({ error: "Method not allowed" });
}
