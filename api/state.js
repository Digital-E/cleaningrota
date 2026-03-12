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

async function syncCalendar() {
  // Signal that a sync is needed
  await kv.set("rota:sync-needed", "1");

  // Try to acquire the lock to process the sync queue
  const acquired = await kv.set("rota:sync-lock", "1", { nx: true, ex: 120 });
  if (!acquired) {
    console.log("Sync in progress — request queued via flag");
    return;
  }

  try {
    while (true) {
      // Acknowledge current flag state
      await kv.set("rota:sync-needed", "0");

      // Fetch authoritative state from Redis
      const state = await kv.get("rota");
      if (state && state.startDate) {
        await doSync(state);
      }

      // Atomic check: if flag was set to 1 again, keep looping. Else delete lock and exit.
      const script = `
        if redis.call("GET", KEYS[1]) == "1" then
          return 1
        else
          redis.call("DEL", KEYS[2])
          return 0
        end`;
      const keepGoing = await kv.eval(script, ["rota:sync-needed", "rota:sync-lock"], []);
      
      if (keepGoing === 0) break;
      console.log("Pending changes detected, re-syncing...");
    }
  } catch (err) {
    await kv.del("rota:sync-lock");
    throw err;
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
  return { calendar: google.calendar({ version: "v3", auth }), calendarId, auth };
}

async function deleteAllRotaEvents(calendar, calendarId, auth) {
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

  if (toDelete.length === 0) return;
  console.log(`Deleting ${toDelete.length} rota events via batch API`);

  const { token } = await auth.getAccessToken();
  const encodedId = encodeURIComponent(calendarId);

  for (let i = 0; i < toDelete.length; i += 50) {
    const chunk = toDelete.slice(i, i + 50);
    const boundary = `rota_del_${Date.now()}`;

    const parts = chunk.map((e, idx) => [
      `--${boundary}`,
      `Content-Type: application/http`,
      `Content-ID: <del${i + idx}>`,
      ``,
      `DELETE /calendar/v3/calendars/${encodedId}/events/${e.id}`,
      ``,
    ].join("\r\n"));

    const body = parts.join("\r\n") + `\r\n--${boundary}--`;

    const res = await fetch("https://www.googleapis.com/batch/calendar/v3", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/mixed; boundary="${boundary}"`,
      },
      body,
    });

    const text = await res.text();
    if (!res.ok) {
      console.error(`Batch delete HTTP ${res.status}:`, text.slice(0, 400));
    } else {
      const failures = (text.match(/HTTP\/1\.1 [45]\d\d/g) || []).length;
      if (failures > 0) console.error(`${failures}/${chunk.length} batch deletes failed`);
    }
  }
}

// Send up to 50 event inserts per HTTP request using the Google Batch API,
// avoiding the per-request rate limit that kills individual concurrent inserts.
async function batchInsertEvents(auth, calendarId, eventsToCreate) {
  if (eventsToCreate.length === 0) return;
  const { token } = await auth.getAccessToken();
  const encodedId = encodeURIComponent(calendarId);

  for (let i = 0; i < eventsToCreate.length; i += 50) {
    const chunk = eventsToCreate.slice(i, i + 50);
    const boundary = `rota_batch_${Date.now()}`;

    const parts = chunk.map((resource, idx) => [
      `--${boundary}`,
      `Content-Type: application/http`,
      `Content-ID: <item${i + idx}>`,
      ``,
      `POST /calendar/v3/calendars/${encodedId}/events`,
      `Content-Type: application/json`,
      ``,
      JSON.stringify(resource),
    ].join("\r\n"));

    const body = parts.join("\r\n") + `\r\n--${boundary}--`;

    const res = await fetch("https://www.googleapis.com/batch/calendar/v3", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/mixed; boundary="${boundary}"`,
      },
      body,
    });

    const text = await res.text();
    if (!res.ok) {
      console.error(`Batch insert HTTP ${res.status}:`, text.slice(0, 400));
    } else {
      const failures = (text.match(/HTTP\/1\.1 [45]\d\d/g) || []).length;
      if (failures > 0) console.error(`${failures}/${chunk.length} batch items failed`);
    }
  }
}

async function doSync({ names, cycleCount, absences, startDate }) {
  const client = makeCalendarClient();
  if (!client) {
    console.log("Calendar env vars not set — skipping sync");
    return;
  }
  const { calendar, calendarId, auth } = client;

  // Delete all existing rota events
  await deleteAllRotaEvents(calendar, calendarId, auth);

  // Build new events
  const baseSchedule = generateBaseSchedule(names, cycleCount);
  const eventsToCreate = [];

  baseSchedule.forEach((weekAssignments, weekIdx) => {
    const absentList = absences[String(weekIdx)] || [];
    const effective = absentList.length > 0
      ? (redistributeChores(weekAssignments, absentList, names)?.assignments ?? weekAssignments)
      : weekAssignments;

    const weekSundayStr = addDays(startDate, weekIdx * 7 + 6);
    const cycleNumber = Math.floor(weekIdx / 5) + 1;
    const weekInCycle = (weekIdx % 5) + 1;

    names.forEach(name => {
      const area = effective[name];
      // Skip absent and break people — only create events for cleaning duties
      if (!area || area === "🏠 Absent" || area === "🌴 Break") return;
      eventsToCreate.push({
        summary: `${area} — ${name}`,
        description: `Cycle ${cycleNumber} · Week ${weekInCycle} of 5`,
        start: { dateTime: `${weekSundayStr}T09:00:00`, timeZone: "Europe/London" },
        end:   { dateTime: `${weekSundayStr}T10:00:00`, timeZone: "Europe/London" },
        extendedProperties: { private: { source: "cleaningrota" } },
      });
    });
  });

  await batchInsertEvents(auth, calendarId, eventsToCreate);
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
        await deleteAllRotaEvents(client.calendar, client.calendarId, client.auth);
      } catch (err) {
        console.error("Calendar clear error:", err);
      }
    }
    return res.status(200).json({ ok: true });
  }

  res.status(405).json({ error: "Method not allowed" });
}
