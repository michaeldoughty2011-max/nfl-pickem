import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

/* ------------------------------------------------------------------ *
 * Pickem Golf — single API function, served at /golf-api/*
 *
 * Deliberately independent of api.mjs (the NFL side) so nothing here can
 * break that. The two share exactly two things, both read-only from here:
 *   - the "players" blob, so a golfer signs in with the same name + PIN
 *   - league.adminPinHash, so the commissioner PIN is the same one
 *
 * Live data: ESPN's public golf feeds.
 *   schedule    site.api.espn.com/.../golf/pga/scoreboard?dates=YYYY0101-YYYY1231
 *   field+board site.web.api.espn.com/.../golf/leaderboard?league=pga&event=<id>
 *   world rank  www.espn.com/golf/rankings  (scraped; see rankMap)
 * ------------------------------------------------------------------ */

const SEASON = 2027;

const SCHEDULE_TTL = 12 * 60 * 60 * 1000; // 12h — the schedule barely moves
const RANK_TTL = 24 * 60 * 60 * 1000;     // 24h — OWGR updates Sundays
const BOARD_TTL_LIVE = 60_000;            // 1 min while play is under way
const BOARD_TTL_IDLE = Number(process.env.PICKEM_IDLE_TTL) || 600_000;

/* Events with no individual stroke-play finish — nothing to place a
   player at, so the commissioner can't put them on the slate. */
const TEAM_EVENTS = /ryder cup|presidents cup|zurich classic|qbe shootout|grant thornton/i;

const store = () => getStore({ name: "pickem", consistency: "strong" });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const fail = (message, status = 400) => json({ ok: false, error: message }, status);

const hash = (salt, pin) =>
  crypto.createHash("sha256").update(`pickem:${salt}:${String(pin)}`).digest("hex");

async function readJSON(key, fallback = null) {
  try {
    const v = await store().get(key, { type: "json" });
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

async function writeJSON(key, value) {
  await store().setJSON(key, value);
}

/* --------------------------- golf league --------------------------- */

const emptyGolf = () => ({
  slate: [],          // event ids the commissioner has switched on
  currentEvent: null, // the one the Picks tab is pointed at
  reopened: {},       // eventId -> true, commissioner override of the lock
  earned: null,       // point chart — awaiting MD's numbers
  payouts: [],
});

async function getGolf() {
  return { ...emptyGolf(), ...((await readJSON("golf:league", null)) || {}) };
}

/* The five who play golf. Falls back to the names MD gave if nobody has
   been flagged yet, so the league works the first time it's opened. */
const GOLF_DEFAULT = ["doug", "tc", "grayson", "bc", "jay"];

async function getPlayers() {
  const all = await readJSON("players", []);
  if (!Array.isArray(all)) return { all: [], golf: [] };
  const flagged = all.filter((p) => p.golf === true);
  const golf = flagged.length ? flagged : all.filter((p) => GOLF_DEFAULT.includes(p.id));
  return { all, golf };
}

/* ----------------------------- the feed ---------------------------- */

async function fetchJSON(url) {
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "pickem-golf/1.0" },
  });
  if (!res.ok) throw new Error(`feed ${res.status}`);
  return res.json();
}

/* --- schedule ---------------------------------------------------- */

async function getSchedule() {
  const key = `golf:sched:${SEASON}`;
  const cached = await readJSON(key, null);
  if (cached && Date.now() - cached.at < SCHEDULE_TTL) return cached;

  let events = [];
  let error = null;
  try {
    const raw = await fetchJSON(
      `https://site.api.espn.com/apis/site/v2/sports/golf/pga/scoreboard?dates=${SEASON}0101-${SEASON}1231`
    );
    events = (raw.events || []).map((e) => ({
      id: String(e.id),
      name: e.name || e.shortName || "Event",
      start: e.date || null,
      end: e.endDate || null,
      team: TEAM_EVENTS.test(e.name || ""),
      major: isMajor(e.name || ""),
    }));
    events.sort((a, b) => String(a.start).localeCompare(String(b.start)));
  } catch (err) {
    error = err.message || String(err);
    if (cached) return { ...cached, stale: true, error };
  }

  const doc = { at: Date.now(), events, error };
  if (events.length) await writeJSON(key, doc);
  return doc;
}

function isMajor(name) {
  return /masters|pga championship|u\.s\. open|the open$|the open champ|british open/i.test(name);
}

/* --- world ranking ------------------------------------------------- *
 * ESPN's JSON ranking endpoints are dead (500/404), so this reads the
 * rankings page and digs the embedded data out of it. ESPN moves that
 * structure around, so rather than hard-coding a path we walk the blob
 * looking for any array whose entries carry both a rank and a name. If
 * none of it works the map comes back empty and the Picks tab falls back
 * to alphabetical with a search box — a worse sort, never a broken app.
 */

async function getRankMap() {
  const cached = await readJSON("golf:rank", null);
  if (cached && Date.now() - cached.at < RANK_TTL) return cached;

  let map = {};
  let error = null;
  try {
    const res = await fetch("https://www.espn.com/golf/rankings", {
      headers: {
        accept: "text/html",
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
      },
    });
    if (!res.ok) throw new Error(`rankings ${res.status}`);
    map = parseRankings(await res.text());
    if (!Object.keys(map).length) throw new Error("no ranking rows found");
  } catch (err) {
    error = err.message || String(err);
    if (cached) return { ...cached, stale: true, error };
  }

  const doc = { at: Date.now(), map, error, count: Object.keys(map).length };
  if (doc.count) await writeJSON("golf:rank", doc);
  return doc;
}

export function parseRankings(html) {
  const out = {};

  // 1. The embedded app state, which is where ESPN actually keeps the table.
  for (const marker of ["window['__espnfitt__']=", 'window["__espnfitt__"]=', "__espnfitt__ ="]) {
    const i = html.indexOf(marker);
    if (i === -1) continue;
    const blob = sliceObject(html, html.indexOf("{", i + marker.length - 1));
    if (!blob) continue;
    try {
      harvest(JSON.parse(blob), out);
    } catch {
      /* fall through to the HTML pass */
    }
    if (Object.keys(out).length) return out;
  }

  // 2. Failing that, read the rendered table rows.
  const rowRe =
    /<tr[^>]*>\s*<td[^>]*>\s*(\d{1,3})\s*<\/td>.*?<a[^>]*>([^<]{2,60})<\/a>/gis;
  let m;
  while ((m = rowRe.exec(html))) {
    const rank = Number(m[1]);
    const name = m[2].trim();
    if (rank >= 1 && rank <= 1000 && name) {
      const k = nameKey(name);
      if (k && out[k] === undefined) out[k] = rank;
    }
  }
  return out;
}

/* Take the balanced {...} starting at `from`, ignoring braces in strings. */
function sliceObject(s, from) {
  if (from < 0) return null;
  let depth = 0;
  let inStr = false;
  let quote = "";
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === quote) inStr = false;
    } else if (c === '"' || c === "'") {
      inStr = true;
      quote = c;
    } else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (!depth) return s.slice(from, i + 1);
    }
  }
  return null;
}

/* Walk anything, pulling out {rank, name} shaped records wherever they sit. */
function harvest(node, out, depth = 0) {
  if (!node || depth > 12) return;
  if (Array.isArray(node)) {
    for (const v of node) harvest(v, out, depth + 1);
    return;
  }
  if (typeof node !== "object") return;

  const rank = firstNumber(node, ["rank", "currentRank", "position", "pos", "rk"]);
  const name = firstString(node, [
    "displayName",
    "fullName",
    "name",
    "athleteName",
    "playerName",
    "shortName",
  ]);
  if (rank !== null && rank >= 1 && rank <= 1000 && name) {
    const k = nameKey(name);
    if (k && out[k] === undefined) out[k] = rank;
  }
  for (const v of Object.values(node)) harvest(v, out, depth + 1);
}

function firstNumber(obj, keys) {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && /^\d{1,4}$/.test(v.trim())) return Number(v.trim());
  }
  return null;
}

function firstString(obj, keys) {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && /[a-z]/i.test(v) && v.trim().length > 2 && v.length < 60)
      return v.trim();
  }
  return null;
}

/* Names come from two different ESPN surfaces, so normalise hard:
   strip accents, punctuation, and suffixes like Jr / III. */
export function nameKey(name) {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(jr|sr|ii|iii|iv)\b/g, "")
    .replace(/[^a-z ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/* --- one tournament ------------------------------------------------ */

export function normalizeEvent(raw) {
  const ev = (raw && raw.events && raw.events[0]) || null;
  if (!ev) return null;

  const comp = (ev.competitions && ev.competitions[0]) || {};
  const competitors = comp.competitors || ev.competitors || [];
  const statusName =
    (ev.status && ev.status.type && ev.status.type.name) ||
    (comp.status && comp.status.type && comp.status.type.name) ||
    "STATUS_SCHEDULED";

  const field = competitors.map((c) => {
    const st = c.status || {};
    const type = (st.type && st.type.name) || "";
    const posText =
      (st.position && (st.position.displayName || st.position.id)) ||
      (st.position && st.position.abbreviation) ||
      "";
    const place = parsePlace(posText);
    const out = {
      id: String((c.athlete && c.athlete.id) || c.id || ""),
      name: (c.athlete && (c.athlete.displayName || c.athlete.fullName)) || "Unknown",
      flag: (c.athlete && c.athlete.flag && c.athlete.flag.href) || null,
      amateur: !!(c.amateur || (c.athlete && c.athlete.amateur)),
      posText: posText && posText !== "-" ? posText : null,
      place,
      cut: /CUT|WITHDRAW|DISQUALIF|WD|DQ/i.test(type) || /CUT|WD|DQ/i.test(st.displayValue || ""),
      out: /WITHDRAW|DISQUALIF/i.test(type),
      scoreDisplay: (c.score && (c.score.displayValue || c.score.value)) ?? null,
      thru: readThru(st),
      round: st.period || null,
      teeTime: st.teeTime || firstTee(c) || null,
      sortOrder: typeof c.sortOrder === "number" ? c.sortOrder : null,
    };
    return out;
  });

  return {
    id: String(ev.id),
    name: ev.name || ev.shortName || "Event",
    start: ev.date || null,
    end: ev.endDate || null,
    purse: ev.displayPurse || null,
    state: statusName === "STATUS_FINAL" ? "final" : statusName === "STATUS_SCHEDULED" ? "pre" : "live",
    field,
  };
}

function parsePlace(text) {
  const m = String(text || "").match(/(\d+)/);
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? n : null;
}

function readThru(st) {
  if (st.thru !== undefined && st.thru !== null) return st.thru;
  const d = st.displayValue || "";
  if (/^F/i.test(d)) return 18;
  const m = d.match(/(\d{1,2})/);
  return m ? Number(m[1]) : null;
}

function firstTee(c) {
  const ls = c.linescores || [];
  for (const l of ls) if (l && l.teeTime) return l.teeTime;
  return null;
}

async function getBoard(eventId, { force = false } = {}) {
  const key = `golf:board:${eventId}`;
  const cached = await readJSON(key, null);
  const ttl = cached && cached.event && cached.event.state === "live" ? BOARD_TTL_LIVE : BOARD_TTL_IDLE;
  if (!force && cached && Date.now() - cached.at < ttl) return cached;

  try {
    const raw = await fetchJSON(
      `https://site.web.api.espn.com/apis/site/v2/sports/golf/leaderboard?league=pga&event=${encodeURIComponent(
        eventId
      )}`
    );
    const event = normalizeEvent(raw);
    if (!event) throw new Error("no event in feed");
    const doc = { at: Date.now(), event };
    await writeJSON(key, doc);
    return doc;
  } catch (err) {
    if (cached) return { ...cached, stale: true, error: err.message || String(err) };
    return { at: Date.now(), event: null, error: err.message || String(err) };
  }
}

/* --------------------------- lock timing --------------------------- */

/* Picks close at the first tee time of the tournament. Until ESPN
   publishes tee times there's nothing to close against, so the event
   going live is the backstop — that way picks can never stay open into
   a round that has already started. */
export function lockInfo(event, golf) {
  if (!event) return { lockAt: null, locked: false, reason: "no event" };
  const tees = event.field.map((f) => f.teeTime).filter(Boolean).map((t) => Date.parse(t)).filter((n) => !Number.isNaN(n));
  const lockAt = tees.length ? Math.min(...tees) : null;
  const started = event.state !== "pre";
  let locked = started || (lockAt !== null && Date.now() >= lockAt);
  if (golf && golf.reopened && golf.reopened[event.id]) locked = false;
  return {
    lockAt,
    locked,
    started,
    reopened: !!(golf && golf.reopened && golf.reopened[event.id]),
  };
}

/* --------------------------- picks & scoring ----------------------- */

async function getPicks(eventId) {
  const out = {};
  try {
    const { blobs } = await store().list({ prefix: `golf:pick:${eventId}:` });
    await Promise.all(
      blobs.map(async (b) => {
        const entry = await readJSON(b.key, null);
        if (entry && entry.playerId) out[entry.playerId] = entry;
      })
    );
  } catch {
    /* nobody has picked yet */
  }
  return out;
}

/* Every golfer a player has already used this season, so they can't be
   picked twice. Keyed by ESPN athlete id, which is stable across events. */
async function usedGolfers(slate) {
  const used = {}; // playerId -> { golferId: {eventId, name} }
  await Promise.all(
    slate.map(async (eventId) => {
      const picks = await getPicks(eventId);
      for (const [pid, entry] of Object.entries(picks)) {
        if (!entry.golferId) continue;
        used[pid] = used[pid] || {};
        if (!used[pid][entry.golferId])
          used[pid][entry.golferId] = { eventId, name: entry.golferName };
      }
    })
  );
  return used;
}

/* A finished tournament, turned into one placement per player.
 *
 * Missed cut (and WD/DQ) all share one spot immediately behind everyone
 * who finished: 70 made the cut, every MC is 71st. Nobody who missed the
 * cut can beat anybody else who missed it.
 */
export function placementsFor(event, picks, golfPlayers) {
  if (!event) return null;
  const madeCut = event.field.filter((f) => f.place !== null && !f.cut).length;
  const mcPlace = madeCut + 1;

  const byId = {};
  for (const f of event.field) byId[f.id] = f;

  const rows = [];
  for (const p of golfPlayers) {
    const pick = picks[p.id];
    if (!pick || !pick.golferId) {
      rows.push({ playerId: p.id, name: p.name, pick: null, place: null, missing: true });
      continue;
    }
    const g = byId[pick.golferId];
    const place = !g ? null : g.cut || g.place === null ? mcPlace : g.place;
    rows.push({
      playerId: p.id,
      name: p.name,
      pick: pick.golferName || (g && g.name) || "—",
      golferId: pick.golferId,
      place,
      cut: !!(g && g.cut),
      posText: g ? g.posText : null,
      scoreDisplay: g ? g.scoreDisplay : null,
      thru: g ? g.thru : null,
      missing: false,
    });
  }

  /* League rule: miss a week and you inherit the worst placement anybody
     recorded that week. It counts against your average; it wins nothing. */
  const recorded = rows.filter((r) => !r.missing && r.place !== null).map((r) => r.place);
  const worst = recorded.length ? Math.max(...recorded) : null;
  for (const r of rows) {
    if (r.missing && worst !== null) {
      r.place = worst;
      r.defaulted = true;
    }
  }

  /* Best placement takes the week; a tie splits it. */
  const live = rows.filter((r) => r.place !== null && !r.defaulted);
  const best = live.length ? Math.min(...live.map((r) => r.place)) : null;
  const winners = best === null ? [] : live.filter((r) => r.place === best);
  const share = winners.length ? 1 / winners.length : 0;
  for (const r of rows) r.win = winners.some((w) => w.playerId === r.playerId) ? share : 0;

  return { rows, mcPlace, madeCut, best, winners: winners.map((w) => w.playerId), share };
}

/* ------------------------- request handling ------------------------ */

export default async (req) => {
  const url = new URL(req.url);
  let route = url.pathname
    .replace(/^\/\.netlify\/functions\/golf/, "")
    .replace(/^\/golf-api/, "")
    .replace(/^\//, "");
  route = route.split("/")[0] || "state";

  let body = {};
  if (req.method === "POST") {
    try {
      body = await req.json();
    } catch {
      return fail("Could not read that request.");
    }
  }

  try {
    switch (route) {
      case "state":
        return await handleState(url);
      case "schedule":
        return await handleSchedule(body);
      case "season":
        return await handleSeason();
      case "pick":
        return await handlePick(body);
      case "mine":
        return await handleMine(body);
      case "admin":
        return await handleAdmin(body);
      default:
        return fail("Unknown request.", 404);
    }
  } catch (err) {
    return fail(`Server error: ${err.message || err}`, 500);
  }
};

export const config = { path: "/golf-api/*" };

/* -------------------------------- state ---------------------------- */

async function handleState(url) {
  const golf = await getGolf();
  const { golf: players } = await getPlayers();
  const eventId = url.searchParams.get("event") || golf.currentEvent;

  if (!eventId) {
    return json({
      ok: true,
      season: SEASON,
      configured: golf.slate.length > 0,
      event: null,
      players: players.map(publicPlayer),
      golf: { slate: golf.slate, currentEvent: null },
    });
  }

  const [board, picks, rank, used] = await Promise.all([
    getBoard(eventId),
    getPicks(eventId),
    getRankMap(),
    usedGolfers(golf.slate),
  ]);

  /* ESPN only publishes a field the week of the tournament. Until then the
     leaderboard comes back empty — but the event still exists and the app
     must name it rather than claim nothing is open. */
  let event = board.event;
  if (!event) {
    const sched = await getSchedule();
    const meta = sched.events.find((e) => e.id === String(eventId));
    if (meta) event = { id: meta.id, name: meta.name, start: meta.start, end: meta.end, state: "pre", field: [] };
  }

  const lock = lockInfo(event, golf);

  /* Rank the field, then sort: ranked players first by rank, everyone
     else after, alphabetically. */
  let field = [];
  if (event) {
    field = event.field.map((f) => ({ ...f, rank: rank.map[nameKey(f.name)] ?? null }));
    field.sort((a, b) => {
      if (a.rank !== null && b.rank !== null) return a.rank - b.rank;
      if (a.rank !== null) return -1;
      if (b.rank !== null) return 1;
      return a.name.localeCompare(b.name);
    });
  }

  const places = event && event.state === "final" ? placementsFor(event, picks, players) : null;

  /* Before the lock, who has picked is public but what they picked is not. */
  const shown = {};
  for (const p of players) {
    const entry = picks[p.id];
    if (!entry) continue;
    shown[p.id] = lock.locked
      ? { golferId: entry.golferId, golferName: entry.golferName, at: entry.at }
      : { hidden: true, at: entry.at };
  }

  return json({
    ok: true,
    season: SEASON,
    configured: golf.slate.length > 0,
    players: players.map(publicPlayer),
    event: event ? { ...event, field } : null,
    feed: { at: board.at, stale: !!board.stale, error: board.error || null },
    rank: { count: rank.count || 0, stale: !!rank.stale, error: rank.error || null },
    lock,
    picks: shown,
    used,
    places,
    golf: { slate: golf.slate, currentEvent: golf.currentEvent, earned: golf.earned, payouts: golf.payouts },
  });
}

const publicPlayer = (p) => ({
  id: p.id,
  name: p.name,
  hasPin: Boolean(p.pinHash),
  active: p.active !== false,
  avatar: p.avatar || 0, // version stamp; 0 = no photo — same as the NFL side
});

async function handleSchedule(body) {
  const golf = await getGolf();
  const sched = await getSchedule();
  return json({
    ok: true,
    season: SEASON,
    at: sched.at,
    error: sched.error || null,
    events: sched.events.map((e) => ({ ...e, on: golf.slate.includes(e.id) })),
    currentEvent: golf.currentEvent,
  });
}

/* ------------------------------- season ---------------------------- */

async function handleSeason() {
  const golf = await getGolf();
  const { golf: players } = await getPlayers();

  const weeks = [];
  for (const eventId of golf.slate) {
    const [board, picks] = await Promise.all([getBoard(eventId), getPicks(eventId)]);
    const event = board.event;
    if (!event) continue;
    const places = placementsFor(event, picks, players);
    weeks.push({
      id: eventId,
      name: event.name,
      start: event.start,
      state: event.state,
      complete: event.state === "final",
      places,
    });
  }
  weeks.sort((a, b) => String(a.start).localeCompare(String(b.start)));

  const totals = {};
  for (const p of players) {
    totals[p.id] = { playerId: p.id, name: p.name, wins: 0, played: 0, placeSum: 0, defaults: 0, best: null };
  }
  for (const w of weeks) {
    if (!w.complete || !w.places) continue;
    for (const r of w.places.rows) {
      const t = totals[r.playerId];
      if (!t) continue;
      t.wins += r.win || 0;
      if (r.place !== null) {
        t.played += 1;
        t.placeSum += r.place;
        if (!r.defaulted && (t.best === null || r.place < t.best)) t.best = r.place;
      }
      if (r.defaulted) t.defaults += 1;
    }
  }
  const standings = Object.values(totals).map((t) => ({
    ...t,
    avgPlace: t.played ? t.placeSum / t.played : null,
  }));
  standings.sort(
    (a, b) => b.wins - a.wins || (a.avgPlace ?? 999) - (b.avgPlace ?? 999) || a.name.localeCompare(b.name)
  );

  return json({
    ok: true,
    season: SEASON,
    standings,
    weeks: weeks.map((w) => ({
      id: w.id,
      name: w.name,
      start: w.start,
      complete: w.complete,
      state: w.state,
      winners: w.places ? w.places.winners : [],
      rows: w.places ? w.places.rows : [],
    })),
    earned: golf.earned,
    payouts: golf.payouts || [],
  });
}

/* -------------------------------- auth ----------------------------- */

async function requirePlayer(body) {
  const { all, golf } = await getPlayers();
  const player = all.find((p) => p.id === body.playerId);
  if (!player) return { error: fail("That player is not in the league.") };
  if (!golf.some((g) => g.id === player.id))
    return { error: fail("You're not in the golf league — ask the commissioner.") };
  const pin = String(body.pin || "").trim();
  if (!player.pinHash || player.pinHash !== hash(player.id, pin))
    return { error: fail("Sign in again — that PIN doesn't match.", 401) };
  return { player, players: all };
}

async function requireAdmin(body) {
  const league = (await readJSON("league", null)) || {};
  const pin = String(body.adminPin || "").trim();
  if (!league.adminPinHash || league.adminPinHash !== hash("admin", pin))
    return { error: fail("Wrong commissioner PIN.", 401) };
  return { league };
}

async function handleMine(body) {
  const auth = await requirePlayer(body);
  if (auth.error) return auth.error;
  const golf = await getGolf();
  const eventId = body.eventId || golf.currentEvent;
  if (!eventId) return json({ ok: true, pick: null });
  const picks = await getPicks(eventId);
  return json({ ok: true, pick: picks[auth.player.id] || null });
}

/* -------------------------------- picks ---------------------------- */

async function handlePick(body) {
  const auth = await requirePlayer(body);
  if (auth.error) return auth.error;
  const golf = await getGolf();
  const eventId = String(body.eventId || golf.currentEvent || "");
  if (!eventId) return fail("No tournament is open for picks yet.");
  if (!golf.slate.includes(eventId)) return fail("That tournament isn't part of the league.");

  const board = await getBoard(eventId);
  const event = board.event;
  if (!event) return fail("The tournament field hasn't loaded — try again in a moment.");

  const lock = lockInfo(event, golf);
  if (lock.locked) return fail("Picks are closed for this tournament.");

  const result = await savePick({
    eventId,
    event,
    playerId: auth.player.id,
    golferId: String(body.golferId || ""),
    slate: golf.slate,
  });
  if (result.error) return fail(result.error);
  return json({ ok: true, pick: result.pick });
}

async function savePick({ eventId, event, playerId, golferId, slate }) {
  if (!golferId) return { error: "Choose a golfer." };
  const golfer = event.field.find((f) => f.id === golferId);
  if (!golfer) return { error: "That golfer isn't in this field." };

  const used = await usedGolfers(slate);
  const mine = used[playerId] || {};
  const prior = mine[golferId];
  if (prior && prior.eventId !== eventId)
    return { error: `You've already used ${golfer.name} this season.` };

  const pick = { playerId, eventId, golferId, golferName: golfer.name, at: Date.now() };
  await writeJSON(`golf:pick:${eventId}:${playerId}`, pick);
  return { pick };
}

/* -------------------------------- admin ---------------------------- */

async function handleAdmin(body) {
  const auth = await requireAdmin(body);
  if (auth.error) return auth.error;
  const golf = await getGolf();
  const action = body.action;

  switch (action) {
    case "setSlate": {
      const sched = await getSchedule();
      const valid = new Set(sched.events.filter((e) => !e.team).map((e) => e.id));
      const ids = (Array.isArray(body.events) ? body.events : []).map(String).filter((id) => valid.has(id));
      golf.slate = ids;
      if (golf.currentEvent && !ids.includes(golf.currentEvent)) golf.currentEvent = null;
      await writeJSON("golf:league", golf);
      return json({ ok: true, slate: golf.slate });
    }

    case "setCurrentEvent": {
      const id = String(body.eventId || "");
      if (id && !golf.slate.includes(id)) return fail("Put that tournament on the slate first.");
      golf.currentEvent = id || null;
      await writeJSON("golf:league", golf);
      return json({ ok: true, currentEvent: golf.currentEvent });
    }

    case "setReopened": {
      const id = String(body.eventId || golf.currentEvent || "");
      if (!id) return fail("No tournament selected.");
      golf.reopened = golf.reopened || {};
      if (body.on) golf.reopened[id] = true;
      else delete golf.reopened[id];
      await writeJSON("golf:league", golf);
      return json({ ok: true, reopened: !!golf.reopened[id] });
    }

    case "pickFor": {
      const eventId = String(body.eventId || golf.currentEvent || "");
      if (!eventId) return fail("No tournament selected.");
      const board = await getBoard(eventId);
      if (!board.event) return fail("The tournament field hasn't loaded yet.");
      const result = await savePick({
        eventId,
        event: board.event,
        playerId: String(body.playerId || ""),
        golferId: String(body.golferId || ""),
        slate: golf.slate,
      });
      if (result.error) return fail(result.error);
      return json({ ok: true, pick: result.pick });
    }

    case "clearPick": {
      const eventId = String(body.eventId || golf.currentEvent || "");
      const playerId = String(body.playerId || "");
      if (!eventId || !playerId) return fail("Pick a tournament and a player.");
      try {
        await store().delete(`golf:pick:${eventId}:${playerId}`);
      } catch {
        /* already gone */
      }
      return json({ ok: true });
    }

    case "setGolfIn": {
      const { all } = await getPlayers();
      const player = all.find((p) => p.id === String(body.playerId || ""));
      if (!player) return fail("No such player.");
      player.golf = !!body.on;
      await writeJSON("players", all);
      return json({ ok: true });
    }

    case "setEarned": {
      golf.earned = body.earned || null;
      await writeJSON("golf:league", golf);
      return json({ ok: true, earned: golf.earned });
    }

    case "addPayout": {
      golf.payouts = golf.payouts || [];
      golf.payouts.push({
        id: crypto.randomUUID(),
        playerId: String(body.playerId || ""),
        amount: Number(body.amount) || 0,
        note: String(body.note || "").slice(0, 60),
      });
      await writeJSON("golf:league", golf);
      return json({ ok: true, payouts: golf.payouts });
    }

    case "removePayout": {
      golf.payouts = (golf.payouts || []).filter((p) => p.id !== body.payoutId);
      await writeJSON("golf:league", golf);
      return json({ ok: true, payouts: golf.payouts });
    }

    case "refresh": {
      const id = String(body.eventId || golf.currentEvent || "");
      if (id) await getBoard(id, { force: true });
      return json({ ok: true });
    }

    default:
      return fail("Unknown commissioner action.");
  }
}
