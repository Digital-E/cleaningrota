import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { AREAS, DIFFICULTY, generateBaseSchedule, redistributeChores } from "./lib/schedule.js";

const FLATMATES_DEFAULT = ["Coloc 1", "Coloc 2", "Coloc 3", "Coloc 4", "Coloc 5"];

const AREA_COLORS = {
  "🍳 Cuisine":       { bg: "#1C1408", border: "#4A3010", text: "#D49030", accent: "#C87820" },
  "🛁 Salle de bain": { bg: "#081510", border: "#0C3E1E", text: "#28B868", accent: "#1A9050" },
  "🚽 Toilettes":     { bg: "#190B0B", border: "#481212", text: "#D04444", accent: "#A82828" },
  "🛋️ Salon":        { bg: "#080D1C", border: "#101E48", text: "#4878C8", accent: "#285898" },
};
const BREAK_STYLE =  { bg: "#100B1C", border: "#2C1850", text: "#8860C0", accent: "#6840A0" };
const ABSENT_STYLE = { bg: "#111010", border: "#1C1A18", text: "#302E2A", accent: "#302E2A" };
const EXTRA_STYLE =  { bg: "#1A1408", border: "#583C10", text: "#C89030", accent: "#C89030" };

const getMonday = (d) => {
  const date = new Date(d);
  const day = date.getDay();
  const diff = date.getDate() - day + (day === 0 ? -6 : 1);
  date.setDate(diff);
  return date;
};

// Returns "2–8 Mar" style range for a given week index relative to startDate
const weekDate = (weekIdx, startDate) => {
  // Ensure startDate is treated as local time (append T00:00:00) then snap to Monday
  const base = startDate ? new Date(startDate.includes("T") ? startDate : `${startDate}T00:00:00`) : new Date();
  const start = getMonday(base);
  start.setDate(start.getDate() + weekIdx * 7);
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  const fmt = (d) => d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
  if (start.getMonth() === end.getMonth()) return `${start.getDate()}–${fmt(end)}`;
  return `${fmt(start)}–${fmt(end)}`;
};


const CSS = `
  @import url('https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,300;0,400;0,600;1,300;1,400&family=Outfit:wght@300;400;500&family=JetBrains+Mono:wght@400;500&display=swap');
  *, *::before, *::after { box-sizing: border-box; }
  .rota-nav-btn:hover:not(:disabled) {
    border-color: #C8952A !important;
    color: #C8952A !important;
    background: rgba(200,149,42,0.06) !important;
  }
  .rota-action-btn:hover {
    border-color: #C8952A !important;
    color: #C8952A !important;
  }
  .rota-table-row:hover td {
    background: rgba(200,149,42,0.03) !important;
  }
  .rota-absence-btn:hover {
    border-color: #3A3530 !important;
    color: #8A8278 !important;
  }
  .rota-cycle-btn:hover:not(.active) {
    border-color: #C8952A !important;
    color: #C8952A !important;
  }
  .rota-mark-btn:hover {
    border-color: #3A3530 !important;
    color: #6A6560 !important;
  }
  .rota-input:focus {
    border-color: #3A3228 !important;
    outline: none;
  }
`;

export default function CleaningRota() {
  const [names, setNames] = useState([...FLATMATES_DEFAULT]);
  const [editing, setEditing] = useState(false);
  const [currentWeek, setCurrentWeek] = useState(0);
  const [cycleCount, setCycleCount] = useState(4);
  const [absences, setAbsences] = useState({});
  const [absenceMode, setAbsenceMode] = useState(false);
  const [startDate, setStartDate] = useState(null);
  const [syncStatus, setSyncStatus] = useState("idle"); // "idle" | "saving" | "saved" | "error"
  const [syncErrorMsg, setSyncErrorMsg] = useState(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const loaded = useRef(false);
  const webcalUrl = import.meta.env.VITE_CALENDAR_WEBCAL_URL;

  // Load persisted state on mount
  useEffect(() => {
    fetch("/api/state")
      .then(r => r.json())
      .then(data => {
        if (data.names) setNames(data.names);
        if (data.cycleCount) setCycleCount(data.cycleCount);
        if (data.absences) setAbsences(data.absences);
        const sd = data.startDate || new Date().toISOString().split("T")[0];
        setStartDate(sd);
        loaded.current = true;
      })
      .catch(() => { loaded.current = true; });
  }, []);

  const saveState = useCallback((overrideNames = names) => {
    if (!startDate) return Promise.resolve();
    setSyncStatus("saving");
    setSyncErrorMsg(null);
    return fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ names: overrideNames, cycleCount, absences, startDate }),
    })
      .then(async (r) => {
        if (!r.ok) throw new Error("Network error");
        const data = await r.json();
        if (data.syncError) {
          setSyncStatus("error");
          setSyncErrorMsg(data.syncError);
        } else {
          setSyncStatus("saved");
        }
      })
      .catch(() => setSyncStatus("error"));
  }, [names, cycleCount, absences, startDate]);

  const resetAll = () => {
    setSyncStatus("saving");
    setSyncErrorMsg(null);
    fetch("/api/state", { method: "DELETE" })
      .then(r => {
        if (!r.ok) { setSyncStatus("error"); return; }
        setNames([...FLATMATES_DEFAULT]);
        setCycleCount(4);
        setAbsences({});
        setCurrentWeek(0);
        setAbsenceMode(false);
        setConfirmReset(false);
        setSyncStatus("saved");
      })
      .catch(() => setSyncStatus("error"));
  };

  // Auto-save + calendar sync, debounced 2s after any rota change
  useEffect(() => {
    if (!loaded.current || !startDate) return;
    setSyncStatus("saving");
    const t = setTimeout(() => saveState(), 2000);
    return () => clearTimeout(t);
  }, [names, cycleCount, absences, startDate]);

  const baseSchedule = useMemo(() => generateBaseSchedule(names, cycleCount), [names, cycleCount]);
  const totalWeeks = cycleCount * 5;

  const getEffective = useCallback((weekIdx) => {
    const base = baseSchedule[weekIdx];
    if (!base) return { assignments: {}, redistribution: null };
    const absentList = absences[weekIdx];
    if (!absentList || absentList.length === 0) return { assignments: base, redistribution: null };
    const result = redistributeChores(base, absentList, names);
    if (!result) return { assignments: base, redistribution: null };
    return { assignments: result.assignments, redistribution: result };
  }, [baseSchedule, absences, names]);

  const { assignments: currentAssignments, redistribution: currentRedist } = getEffective(currentWeek);
  const currentAbsent = absences[currentWeek] || [];

  const fairnessLedger = useMemo(() => {
    const ledger = {};
    names.forEach(n => { ledger[n] = { extraShifts: 0, totalDifficulty: 0, absences: 0 }; });
    Object.entries(absences).forEach(([weekIdx, absentList]) => {
      const base = baseSchedule[parseInt(weekIdx)];
      if (!base) return;
      const result = redistributeChores(base, absentList, names);
      if (!result) return;
      absentList.forEach(p => { if (ledger[p]) ledger[p].absences += 1; });
      Object.entries(result.extraDuties).forEach(([person, duty]) => {
        if (!ledger[person]) return;
        if (duty.type === "called_in") {
          ledger[person].extraShifts += 1;
          ledger[person].totalDifficulty += duty.difficulty;
        } else if (duty.type === "upgraded") {
          ledger[person].totalDifficulty += duty.difficulty;
        }
      });
    });
    return ledger;
  }, [absences, baseSchedule, names]);

  const hasAnyAbsences = Object.keys(absences).length > 0;

  const handleNameChange = (index, value) => {
    const updated = [...names];
    updated[index] = value;
    setNames(updated);
  };

  const toggleAbsent = (person) => {
    setAbsences(prev => {
      const list = prev[currentWeek] ? [...prev[currentWeek]] : [];
      const idx = list.indexOf(person);
      if (idx >= 0) list.splice(idx, 1);
      else list.push(person);
      if (list.length === 0) {
        const next = { ...prev };
        delete next[currentWeek];
        return next;
      }
      return { ...prev, [currentWeek]: list };
    });
  };

  const clearAllAbsences = (weekIdx) => {
    setAbsences(prev => { const n = { ...prev }; delete n[weekIdx]; return n; });
    setAbsenceMode(false);
  };

  const getStyle = (area) => {
    if (area === "🌴 Break") return BREAK_STYLE;
    if (area === "🏠 Absent") return ABSENT_STYLE;
    return AREA_COLORS[area] || { bg: "#111", border: "#222", text: "#888", accent: "#888" };
  };

  const cycleNumber = Math.floor(currentWeek / 5) + 1;
  const weekInCycle = (currentWeek % 5) + 1;
  const allAbsentCandidates = names;

  return (
    <>
      <style>{CSS}</style>
      <div style={{
        minHeight: "100vh",
        background: "radial-gradient(ellipse 100% 55% at 50% -5%, #1C1610 0%, #0B0A09 60%)",
        fontFamily: "'Outfit', sans-serif",
        padding: "52px 20px 64px",
        color: "#EAE5DC",
      }}>
        <div style={{ maxWidth: 860, margin: "0 auto" }}>

          {/* Header */}
          <div style={{ textAlign: "center", marginBottom: 52 }}>
            <p style={{
              fontSize: 9, letterSpacing: 7, textTransform: "uppercase",
              color: "#3A3530", marginBottom: 14,
              fontFamily: "'JetBrains Mono', monospace", fontWeight: 500,
            }}>Ménage Coloc</p>
            <h1 style={{
              fontSize: 60, fontWeight: 300, color: "#EAE5DC",
              margin: 0, lineHeight: 1,
              fontFamily: "'Cormorant Garamond', serif", letterSpacing: 3,
            }}>Le Planning</h1>
            <div style={{
              width: 48, height: 1,
              background: "linear-gradient(90deg, transparent, #C8952A, transparent)",
              margin: "22px auto 16px",
            }} />
            <p style={{ fontSize: 11, color: "#3A3530", margin: 0, letterSpacing: 1.5, fontWeight: 300 }}>
              5 colocs · 4 zones · rotation équitable
            </p>
          </div>

          {/* Sync Panel */}
          <div style={{
            background: "#111010", borderRadius: 12,
            padding: "14px 20px", marginBottom: 28,
            border: "1px solid #1E1C19",
            display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
              {webcalUrl ? (
                <div>
                  <p style={{ fontSize: 9, color: "#3A3530", letterSpacing: 3, textTransform: "uppercase", fontFamily: "'JetBrains Mono', monospace", margin: "0 0 4px" }}>Abonnement Calendrier</p>
                  <a href={webcalUrl} style={{ fontSize: 11, color: "#C8952A", fontFamily: "'JetBrains Mono', monospace", wordBreak: "break-all", textDecoration: "none" }}>
                    {webcalUrl}
                  </a>
                </div>
              ) : (
                <p style={{ fontSize: 11, color: "#3A3530", fontFamily: "'JetBrains Mono', monospace", margin: 0 }}>
                  Ajouter <code style={{ color: "#5A5550" }}>VITE_CALENDAR_WEBCAL_URL</code> pour le lien
                </p>
              )}
            </div>
            <div style={{ fontSize: 10, fontFamily: "'JetBrains Mono', monospace", letterSpacing: 1 }}>
              {syncStatus === "saving" && <span style={{ color: "#5A5550" }}>synchro…</span>}
              {syncStatus === "saved"  && <span style={{ color: "#28B868" }}>✓ synchro</span>}
              {syncStatus === "error"  && <span style={{ color: "#D04444" }}>{syncErrorMsg ? `échec: ${syncErrorMsg}` : "échec synchro"}</span>}
            </div>
          </div>

          {/* Area Legend */}
          <div style={{ display: "flex", gap: 6, justifyContent: "center", marginBottom: 32, flexWrap: "wrap" }}>
            {AREAS.map(area => {
              const c = AREA_COLORS[area];
              return (
                <div key={area} style={{
                  background: c.bg, border: `1px solid ${c.border}`,
                  borderRadius: 6, padding: "5px 12px",
                  fontSize: 11, color: c.text,
                  display: "flex", alignItems: "center", gap: 7,
                  letterSpacing: 0.3,
                }}>
                  <span style={{ fontSize: 14 }}>{area.split(" ")[0]}</span>
                  <span style={{ opacity: 0.8 }}>{area.split(" ").slice(1).join(" ")}</span>
                  <span style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 8, opacity: 0.4, letterSpacing: 1 }}>{"★".repeat(DIFFICULTY[area])}</span>
                </div>
              );
            })}
          </div>

          {/* Names Editor */}
          <div style={{
            background: "#111010", borderRadius: 12,
            padding: "20px 24px", marginBottom: 12,
            border: "1px solid #1E1C19",
          }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: editing ? 16 : 0 }}>
              <span style={{ fontSize: 9, color: "#3A3530", letterSpacing: 4, textTransform: "uppercase", fontFamily: "'JetBrains Mono', monospace" }}>Colocs</span>
              <button className="rota-action-btn" onClick={() => { if (editing) saveState(); setEditing(!editing); }} style={{
                background: "none", border: "1px solid #272320", borderRadius: 6,
                padding: "5px 14px", cursor: "pointer", fontSize: 11,
                color: "#5A5550", fontFamily: "inherit", letterSpacing: 0.5, transition: "all 0.15s",
              }}>{editing ? "Terminé" : "Modifier"}</button>
            </div>
            {editing ? (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                {names.map((name, i) => (
                  <input key={i} value={name} onChange={(e) => handleNameChange(i, e.target.value)}
                    className="rota-input"
                    style={{
                      flex: "1 1 140px", padding: "9px 14px",
                      border: "1px solid #272320", borderRadius: 8,
                      fontSize: 14, fontFamily: "inherit",
                      background: "#181614", color: "#EAE5DC",
                      transition: "border-color 0.15s",
                    }} />
                ))}
              </div>
            ) : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 12 }}>
                {names.map((name, i) => (
                  <span key={i} style={{
                    background: "#181614", border: "1px solid #222018",
                    padding: "4px 12px", borderRadius: 20,
                    fontSize: 13, color: "#6A6560", letterSpacing: 0.3,
                  }}>{name}</span>
                ))}
              </div>
            )}
          </div>

          {/* Week Navigator */}
          <div style={{
            background: "#111010", borderRadius: 12,
            padding: "28px", marginBottom: 12,
            border: "1px solid #1E1C19",
            display: "flex", alignItems: "center", justifyContent: "space-between",
          }}>
            <button className="rota-nav-btn"
              onClick={() => { setCurrentWeek(Math.max(0, currentWeek - 1)); setAbsenceMode(false); }}
              disabled={currentWeek === 0}
              style={{
                background: "none", border: "1px solid #272320", borderRadius: 8,
                padding: "10px 20px", cursor: currentWeek === 0 ? "default" : "pointer",
                fontSize: 18, color: currentWeek === 0 ? "#222018" : "#5A5550",
                fontFamily: "inherit", transition: "all 0.15s",
              }}>←</button>

            <div style={{ textAlign: "center" }}>
              <div style={{
                fontSize: 52, fontWeight: 300, color: "#EAE5DC",
                fontFamily: "'Cormorant Garamond', serif",
                lineHeight: 1, letterSpacing: 2,
              }}>Semaine {currentWeek + 1}</div>
              <div style={{
                fontSize: 9, color: "#C8952A", letterSpacing: 4,
                marginTop: 8, fontFamily: "'JetBrains Mono', monospace", fontWeight: 500,
              }}>CYCLE {cycleNumber} · SEMAINE {weekInCycle} SUR 5</div>
              <div style={{
                fontSize: 11, color: "#3A3530", letterSpacing: 0.5,
                marginTop: 5, fontFamily: "'JetBrains Mono', monospace",
              }}>{weekDate(currentWeek, startDate)}</div>
            </div>

            <button className="rota-nav-btn"
              onClick={() => { setCurrentWeek(Math.min(totalWeeks - 1, currentWeek + 1)); setAbsenceMode(false); }}
              disabled={currentWeek === totalWeeks - 1}
              style={{
                background: "none", border: "1px solid #272320", borderRadius: 8,
                padding: "10px 20px", cursor: currentWeek === totalWeeks - 1 ? "default" : "pointer",
                fontSize: 18, color: currentWeek === totalWeeks - 1 ? "#222018" : "#5A5550",
                fontFamily: "inherit", transition: "all 0.15s",
              }}>→</button>
          </div>

          {/* Redistribution Banner */}
          {currentRedist && (
            <div style={{
              background: "#171208",
              border: "1px solid #4A3010",
              borderLeft: "3px solid #C8952A",
              borderRadius: 10, padding: "14px 20px", marginBottom: 12,
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10 }}>
                <div style={{ flex: 1 }}>
                  <div style={{
                    fontSize: 10, color: "#C8952A", letterSpacing: 2,
                    fontFamily: "'JetBrains Mono', monospace", marginBottom: 7,
                  }}>
                    ⚡ {currentAbsent.length} ABSENT(S) ({currentAbsent.join(", ")}) — REDISTRIBUÉ
                  </div>
                  <div style={{ fontSize: 12, color: "#5A5040", lineHeight: 1.8 }}>
                    {currentRedist.skippedAreas.length > 0 && (
                      <span>Sauté : {currentRedist.skippedAreas.map(a => a.split(" ").slice(1).join(" ")).join(", ")}. </span>
                    )}
                    {Object.entries(currentRedist.extraDuties).filter(([, d]) => d.type === "called_in").map(([person, d]) => (
                      <span key={person}><span style={{ color: "#C8B090" }}>{person}</span> appelé en renfort → {d.area}. </span>
                    ))}
                    {Object.entries(currentRedist.extraDuties).filter(([, d]) => d.type === "upgraded").map(([person, d]) => (
                      <span key={person}><span style={{ color: "#C8B090" }}>{person}</span> passe à {d.area}. </span>
                    ))}
                  </div>
                </div>
                <button className="rota-action-btn" onClick={() => clearAllAbsences(currentWeek)} style={{
                  background: "none", border: "1px solid #4A3010",
                  borderRadius: 6, padding: "4px 12px", cursor: "pointer",
                  fontSize: 10, color: "#5A5040", fontFamily: "inherit",
                  whiteSpace: "nowrap", transition: "all 0.15s",
                }}>Effacer</button>
              </div>
            </div>
          )}

          {/* Assignment Cards */}
          <div style={{ display: "grid", gap: 7, marginBottom: 12 }}>
            {names.map((name) => {
              const areaStr = currentAssignments[name];
              if (!areaStr) return null;
              
              const isBreak = areaStr === "🌴 Pause";
              const isAbsent = areaStr === "🏠 Absent";
              const areas = (isBreak || isAbsent) ? [areaStr] : areaStr.split(" + ");
              
              // Use style of first area for border accent if multiple
              const primarySt = getStyle(areas[0]);
              
              const extraInfo = currentRedist?.extraDuties?.[name];
              const wasCalledIn = extraInfo?.type === "called_in";
              const wasUpgraded = extraInfo?.type === "upgraded";
              const wasReassigned = extraInfo?.type === "reassigned";
              const hasExtra = wasCalledIn || wasUpgraded;
              // const difficulty = DIFFICULTY[area]; // Calculated per pill

              return (
                <div key={name} style={{
                  background: "#111010",
                  border: "1px solid #1E1C19",
                  borderLeft: `3px solid ${isAbsent ? "#1C1A17" : hasExtra ? EXTRA_STYLE.accent : primarySt.accent}`,
                  borderRadius: 10, padding: "14px 20px",
                  display: "flex", justifyContent: "space-between", alignItems: "center",
                  opacity: isAbsent ? 0.3 : 1,
                  transition: "opacity 0.2s",
                }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 9, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 15, color: "#D8D0C4", fontWeight: 400, letterSpacing: 0.3 }}>{name}</span>
                    {wasCalledIn && (
                      <span style={{
                        fontSize: 8, color: "#C89030",
                        background: "rgba(200,144,48,0.1)", border: "1px solid #4A3010",
                        padding: "2px 7px", borderRadius: 4,
                        fontFamily: "'JetBrains Mono', monospace", letterSpacing: 2,
                      }}>RENFORT</span>
                    )}
                    {wasUpgraded && (
                      <span style={{
                        fontSize: 8, color: "#C89030",
                        background: "rgba(200,144,48,0.1)", border: "1px solid #4A3010",
                        padding: "2px 7px", borderRadius: 4,
                        fontFamily: "'JetBrains Mono', monospace", letterSpacing: 2,
                      }}>PROMU</span>
                    )}
                    {wasReassigned && (
                      <span style={{
                        fontSize: 8, color: "#3A3530",
                        background: "rgba(58,53,48,0.2)", border: "1px solid #272320",
                        padding: "2px 7px", borderRadius: 4,
                        fontFamily: "'JetBrains Mono', monospace", letterSpacing: 2,
                      }}>DÉPLACÉ</span>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {areas.map((area, idx) => {
                      const st = getStyle(area);
                      const diff = DIFFICULTY[area];
                      return (
                        <div key={idx} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          {diff && !isBreak && !isAbsent && (
                            <span style={{
                              fontSize: 8, color: st.text, opacity: 0.3,
                              fontFamily: "'JetBrains Mono', monospace", letterSpacing: 1,
                            }}>{"★".repeat(diff)}</span>
                          )}
                          <span style={{
                            fontSize: 13,
                            color: isAbsent ? "#252320" : st.text,
                            fontStyle: (isBreak || isAbsent) ? "italic" : "normal",
                            fontWeight: (isBreak || isAbsent) ? 300 : 400,
                            background: isAbsent ? "transparent" : st.bg,
                            border: `1px solid ${isAbsent ? "transparent" : st.border}`,
                            padding: "3px 14px", borderRadius: 20,
                            letterSpacing: 0.3,
                          }}>{area}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Absence UI */}
          <div style={{
            background: "#111010", borderRadius: 12,
            padding: "18px 24px", marginBottom: 12,
            border: "1px solid #1E1C19",
          }}>
            {!absenceMode ? (
              <button className="rota-mark-btn" onClick={() => setAbsenceMode(true)} style={{
                width: "100%", background: "none",
                border: "1px dashed #232018",
                borderRadius: 8, padding: "14px", cursor: "pointer",
                fontSize: 12, color: "#3A3530", fontFamily: "inherit",
                transition: "all 0.15s", letterSpacing: 0.5,
              }}>Gérer les absences cette semaine</button>
            ) : (
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
                  <span style={{ fontSize: 9, color: "#3A3530", letterSpacing: 4, textTransform: "uppercase", fontFamily: "'JetBrains Mono', monospace" }}>Basculer absent</span>
                  <button className="rota-action-btn" onClick={() => setAbsenceMode(false)} style={{
                    background: "none", border: "1px solid #272320", borderRadius: 6,
                    padding: "4px 12px", cursor: "pointer", fontSize: 11,
                    color: "#5A5550", fontFamily: "inherit", transition: "all 0.15s",
                  }}>Terminé</button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  {allAbsentCandidates.map(name => {
                    const isMarked = currentAbsent.includes(name);
                    const origArea = baseSchedule[currentWeek]?.[name] || "";
                    const isOnBreak = origArea === "🌴 Pause";
                    return (
                      <button key={name} className="rota-absence-btn" onClick={() => toggleAbsent(name)} style={{
                        padding: "10px 16px", borderRadius: 8,
                        border: isMarked ? "1px solid #481212" : "1px solid #232018",
                        background: isMarked ? "#190B0B" : "#181614",
                        cursor: "pointer", fontSize: 13,
                        fontFamily: "inherit",
                        color: isMarked ? "#D04444" : "#4A4540",
                        transition: "all 0.15s", textAlign: "left",
                      }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span style={{ fontSize: 9, fontFamily: "'JetBrains Mono', monospace", opacity: 0.6 }}>
                            {isMarked ? "✕" : "○"}
                          </span>
                          {name}
                        </div>
                        <div style={{ fontSize: 10, color: isMarked ? "#5A1818" : "#2A2820", marginTop: 3, letterSpacing: 0.3 }}>
                          {isOnBreak ? "en pause" : origArea}
                        </div>
                      </button>
                    );
                  })}
                </div>
                {currentAbsent.length > 0 && (
                  <div style={{
                    marginTop: 12, padding: "9px 14px",
                    background: "#171208", borderRadius: 7,
                    border: "1px solid #4A3010",
                    fontSize: 10, color: "#C8952A",
                    fontFamily: "'JetBrains Mono', monospace", letterSpacing: 0.5,
                  }}>
                    {(() => {
                      const present = names.filter(n => !currentAbsent.includes(n)).length;
                      const coverable = Math.min(present, 4);
                      const skipped = 4 - coverable;
                      return `${currentAbsent.length} absents · ${present} présents · ${coverable} zone${coverable !== 1 ? "s" : ""} couvertes${skipped > 0 ? ` · ${skipped} sautées` : ""}`;
                    })()}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Fairness Ledger */}
          {hasAnyAbsences && (
            <div style={{
              background: "#111010", borderRadius: 12,
              padding: "20px 24px", marginBottom: 12,
              border: "1px solid #1E1C19",
            }}>
              <div style={{ marginBottom: 16 }}>
                <span style={{ fontSize: 9, color: "#3A3530", letterSpacing: 4, textTransform: "uppercase", fontFamily: "'JetBrains Mono', monospace" }}>Registre d'Équité</span>
                <p style={{ fontSize: 10, color: "#2A2820", margin: "5px 0 0", letterSpacing: 0.5, fontFamily: "'JetBrains Mono', monospace" }}>
                  Cuisine ★★★★ · Salle de bain ★★★ · Toilettes ★★ · Salon ★
                </p>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(130px, 1fr))", gap: 8 }}>
                {names.map(name => {
                  const data = fairnessLedger[name];
                  const netScore = data.totalDifficulty - (data.absences * 2);
                  const accentColor = netScore > 0 ? "#28B868" : netScore < 0 ? "#D04444" : "#3A3530";
                  const borderColor = netScore > 0 ? "#0C3E1E" : netScore < 0 ? "#481212" : "#1E1C19";
                  return (
                    <div key={name} style={{
                      background: "#181614", border: `1px solid ${borderColor}`,
                      borderRadius: 8, padding: "14px", textAlign: "center",
                    }}>
                      <div style={{
                        fontSize: 12, color: "#6A6560", marginBottom: 10,
                        whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
                        letterSpacing: 0.3,
                      }}>{name}</div>
                      <div style={{ display: "flex", justifyContent: "center", gap: 12, fontSize: 10, color: "#3A3530", marginBottom: 10 }}>
                        <div>
                          <div style={{
                            fontFamily: "'JetBrains Mono', monospace", fontSize: 20, fontWeight: 500,
                            color: data.extraShifts > 0 ? "#28B868" : "#2A2820",
                            lineHeight: 1, marginBottom: 4,
                          }}>{data.extraShifts}</div>
                          <div style={{ letterSpacing: 0.5 }}>extra</div>
                        </div>
                        <div style={{ width: 1, background: "#1E1C19" }} />
                        <div>
                          <div style={{
                            fontFamily: "'JetBrains Mono', monospace", fontSize: 20, fontWeight: 500,
                            color: data.absences > 0 ? "#D04444" : "#2A2820",
                            lineHeight: 1, marginBottom: 4,
                          }}>{data.absences}</div>
                          <div style={{ letterSpacing: 0.5 }}>absences</div>
                        </div>
                      </div>
                      <div style={{
                        fontSize: 9, color: accentColor,
                        fontFamily: "'JetBrains Mono', monospace", letterSpacing: 1,
                        borderTop: `1px solid ${borderColor}`, paddingTop: 8,
                      }}>
                        {netScore > 0 ? "+" : ""}{netScore} pts
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Full Schedule Table */}
          <div style={{
            background: "#111010", borderRadius: 12,
            padding: "20px 24px",
            border: "1px solid #1E1C19", overflowX: "auto",
          }}>
            <p style={{
              fontSize: 9, letterSpacing: 4, textTransform: "uppercase",
              color: "#3A3530", marginBottom: 16, marginTop: 0,
              fontFamily: "'JetBrains Mono', monospace",
            }}>Planning Complet — {totalWeeks} Semaines</p>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr>
                  <th style={{
                    textAlign: "left", padding: "8px 12px 10px",
                    borderBottom: "1px solid #1E1C19",
                    color: "#3A3530", fontWeight: 500, fontSize: 8,
                    fontFamily: "'JetBrains Mono', monospace", letterSpacing: 2,
                  }}>SEM</th>
                  {names.map(name => (
                    <th key={name} style={{
                      textAlign: "center", padding: "8px 4px 10px",
                      borderBottom: "1px solid #1E1C19",
                      color: "#3A3530", fontWeight: 500, fontSize: 8,
                      fontFamily: "'JetBrains Mono', monospace", letterSpacing: 1.5,
                    }}>{name.toUpperCase().substring(0, 9)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {baseSchedule.map((_, weekIdx) => {
                  const { assignments: wa, redistribution: rd } = getEffective(weekIdx);
                  const isCycleBoundary = weekIdx > 0 && weekIdx % 5 === 0;
                  const isCurrentRow = weekIdx === currentWeek;
                  const weekAbsent = absences[weekIdx] || [];
                  const hasAbsence = weekAbsent.length > 0;
                  return (
                    <tr key={weekIdx} className="rota-table-row"
                      onClick={() => { setCurrentWeek(weekIdx); setAbsenceMode(false); }}
                      style={{
                        cursor: "pointer",
                        borderTop: isCycleBoundary ? "1px solid #272320" : "none",
                      }}>
                      <td style={{
                        padding: "7px 12px", borderBottom: "1px solid #161412",
                        borderLeft: isCurrentRow ? "2px solid #C8952A" : "2px solid transparent",
                        fontFamily: "'JetBrains Mono', monospace",
                        fontWeight: isCurrentRow ? 500 : 400,
                        color: isCurrentRow ? "#C8952A" : "#3A3530",
                        fontSize: 11, whiteSpace: "nowrap",
                        background: isCurrentRow ? "rgba(200,149,42,0.05)" : "transparent",
                      }}>
                        {weekIdx + 1}
                        {hasAbsence && <span style={{ color: "#C8952A", marginLeft: 3, fontSize: 10, opacity: 0.6 }}>⚡</span>}
                        <div style={{
                          fontSize: 9, fontWeight: 400, marginTop: 2, letterSpacing: 0.2,
                          color: isCurrentRow ? "#7A6030" : "#252220",
                        }}>{weekDate(weekIdx, startDate)}</div>
                      </td>
                      {names.map(name => {
                        const areaStr = wa[name];
                        const isBreak = areaStr === "🌴 Pause";
                        const isAbsent = areaStr === "🏠 Absent";
                        const areas = (isBreak || isAbsent) ? [areaStr] : areaStr.split(" + ");
                        
                        const extraInfo = rd?.extraDuties?.[name];
                        const hasExtra = extraInfo?.type === "called_in" || extraInfo?.type === "upgraded";
                        
                        return (
                          <td key={name} style={{
                            padding: "7px 3px", borderBottom: "1px solid #161412",
                            textAlign: "center",
                            background: isCurrentRow ? "rgba(200,149,42,0.03)" : "transparent",
                          }}>
                            {areas.map((area, idx) => {
                              const st = getStyle(area);
                              return (
                                <span key={idx} style={{
                                  display: "inline-block",
                                  background: isAbsent ? "transparent" : hasExtra ? EXTRA_STYLE.bg : st.bg,
                                  color: isAbsent ? "#201E1C" : hasExtra ? EXTRA_STYLE.text : st.text,
                                  padding: "2px 6px", borderRadius: 4, fontSize: 9,
                                  fontWeight: (isBreak || isAbsent) ? 300 : 400,
                                  fontStyle: (isBreak || isAbsent) ? "italic" : "normal",
                                  border: `1px solid ${isAbsent ? "transparent" : hasExtra ? EXTRA_STYLE.border : st.border}`,
                                  whiteSpace: "nowrap",
                                  textDecoration: isAbsent ? "line-through" : "none",
                                  letterSpacing: 0.2,
                                  margin: "0 2px",
                                }}>
                                  {isAbsent ? "Absent" : isBreak ? "Pause" : area.replace(/^..\s/, "")}
                                </span>
                              );
                            })}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Cycle Count */}
          <div style={{ marginTop: 14, display: "flex", justifyContent: "center", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 8, color: "#2A2820", fontFamily: "'JetBrains Mono', monospace", letterSpacing: 4 }}>CYCLES</span>
            {[2, 4, 6, 8].map(n => (
              <button key={n}
                className={`rota-cycle-btn${cycleCount === n ? " active" : ""}`}
                onClick={() => { setCycleCount(n); setCurrentWeek(Math.min(currentWeek, n * 5 - 1)); }}
                style={{
                  background: cycleCount === n ? "#C8952A" : "none",
                  color: cycleCount === n ? "#0B0A09" : "#3A3530",
                  border: `1px solid ${cycleCount === n ? "#C8952A" : "#232018"}`,
                  borderRadius: 6, padding: "5px 13px",
                  cursor: "pointer", fontSize: 12,
                  fontFamily: "inherit", fontWeight: cycleCount === n ? 500 : 400,
                  transition: "all 0.15s",
                }}>{n}</button>
            ))}
          </div>

          <p style={{
            textAlign: "center", fontSize: 9, color: "#252220",
            marginTop: 36, lineHeight: 2.2, letterSpacing: 1,
            fontFamily: "'JetBrains Mono', monospace",
          }}>
            Chaque cycle de 5 semaines : chacun fait toutes les zones et a une semaine de pause.<br />
            Les absences redistribuent les tâches — les zones prioritaires restent couvertes.<br />
            Le registre d'équité suit la charge supplémentaire via les points de difficulté.
          </p>

          {/* Reset */}
          <div style={{ textAlign: "center", marginTop: 20 }}>
            {confirmReset ? (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
                <span style={{ fontSize: 9, color: "#5A3030", fontFamily: "'JetBrains Mono', monospace", letterSpacing: 0.5 }}>
                  Efface tous les noms, absences et événements calendrier.
                </span>
                <button onClick={resetAll} style={{
                  background: "none", border: "1px solid #481212", borderRadius: 6,
                  padding: "4px 12px", cursor: "pointer", fontSize: 9,
                  color: "#D04444", fontFamily: "inherit", letterSpacing: 1,
                }}>Confirmer</button>
                <button onClick={() => setConfirmReset(false)} style={{
                  background: "none", border: "1px solid #272320", borderRadius: 6,
                  padding: "4px 12px", cursor: "pointer", fontSize: 9,
                  color: "#3A3530", fontFamily: "inherit", letterSpacing: 1,
                }}>Annuler</button>
              </div>
            ) : (
              <button onClick={() => setConfirmReset(true)} style={{
                background: "none", border: "none", cursor: "pointer",
                fontSize: 9, color: "#252220", fontFamily: "'JetBrains Mono', monospace",
                letterSpacing: 1, textDecoration: "underline", padding: 0,
              }}>réinitialiser tout</button>
            )}
          </div>

        </div>
      </div>
    </>
  );
}
