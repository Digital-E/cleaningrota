export const AREAS = ["🍳 Cuisine", "🛁 Salle de bain", "🚽 Toilettes", "🛋️ Salon"];
export const DIFFICULTY = { "🍳 Cuisine": 4, "🛁 Salle de bain": 3, "🚽 Toilettes": 2, "🛋️ Salon": 1 };

export function generateBaseSchedule(names, cycles = 4) {
  const allWeeks = [];
  for (let cycle = 0; cycle < cycles; cycle++) {
    for (let week = 0; week < 5; week++) {
      const assignments = {};
      for (let p = 0; p < 5; p++) {
        if (p === week) {
          assignments[names[p]] = "🌴 Pause";
        } else {
          // (p - week + 5) % 5 gives values 1–4 (never 0 since p ≠ week)
          // Subtracting 1 maps to 0–3 for unique area indices per week
          const offset = (p - week + 5) % 5;
          const areaIdx = (offset - 1 + 2 * cycle) % 4;
          assignments[names[p]] = AREAS[areaIdx];
        }
      }
      allWeeks.push(assignments);
    }
  }
  return allWeeks;
}

export function redistributeChores(baseAssignments, absentPeople, names) {
  if (!absentPeople || absentPeople.length === 0) return null;

  const absentSet = new Set(absentPeople);
  const presentPeople = names.filter(n => !absentSet.has(n));

  if (presentPeople.length === 0) {
    const result = {};
    names.forEach(n => { result[n] = absentSet.has(n) ? "🏠 Absent" : baseAssignments[n]; });
    return { assignments: result, skippedAreas: [...AREAS], extraDuties: {} };
  }

  const areasByPriority = [...AREAS];
  const maxAreas = presentPeople.length;
  const areasToKeep = areasByPriority.slice(0, Math.min(maxAreas, areasByPriority.length));
  const skippedAreas = areasByPriority.slice(Math.min(maxAreas, areasByPriority.length));

  const newAssignments = {};
  names.forEach(n => { newAssignments[n] = absentSet.has(n) ? "🏠 Absent" : null; });

  const assigned = new Set();
  const extraDuties = {};

  const presentWorkers = presentPeople.filter(n => baseAssignments[n] !== "🌴 Pause");
  presentWorkers.forEach(person => {
    const orig = baseAssignments[person];
    if (areasToKeep.includes(orig) && !assigned.has(orig)) {
      newAssignments[person] = orig;
      assigned.add(orig);
    }
  });

  const remainingAreas = areasToKeep.filter(a => !assigned.has(a));
  const unassigned = presentPeople.filter(n => !newAssignments[n] || newAssignments[n] === null);

  let idx = 0;
  for (const person of unassigned) {
    if (idx < remainingAreas.length) {
      const area = remainingAreas[idx];
      newAssignments[person] = area;
      assigned.add(area);
      idx++;

      const origArea = baseAssignments[person];
      if (origArea === "🌴 Pause") {
        extraDuties[person] = { type: "called_in", area, difficulty: DIFFICULTY[area] || 0 };
      } else if (origArea !== area) {
        const origDiff = DIFFICULTY[origArea] || 0;
        const newDiff = DIFFICULTY[area] || 0;
        if (newDiff > origDiff) {
          extraDuties[person] = { type: "upgraded", from: origArea, area, difficulty: newDiff - origDiff };
        } else {
          extraDuties[person] = { type: "reassigned", from: origArea, area, difficulty: 0 };
        }
      }
    } else {
      newAssignments[person] = "🌴 Pause";
    }
  }

  return { assignments: newAssignments, skippedAreas, extraDuties };
}
