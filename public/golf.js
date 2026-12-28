/* Pickem Golf — one golfer a week, nobody twice all season.
 *
 * Deliberately standalone: it shares the players and the PINs with the
 * football side (via /api/login and /api/avatar) but none of its code, so
 * nothing here can disturb that league.
 */
(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const view = $("#view");

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );

  const hueFor = (id) => {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
    return h;
  };

  const initialsOf = (name) =>
    String(name || "?")
      .split(/\s+/)
      .map((w) => w[0])
      .join("")
      .slice(0, 2)
      .toUpperCase();

  function avatarHtml(p, cls = "") {
    if (!p) return "";
    if (p.avatar)
      return `<span class="avatar ${cls}"><img src="/api/avatar?p=${encodeURIComponent(
        p.id
      )}&v=${p.avatar}" alt="" loading="lazy"></span>`;
    return `<span class="avatar ${cls}" style="background:hsl(${hueFor(
      p.id
    )} 50% 40%);color:#fff">${esc(initialsOf(p.name))}</span>`;
  }

  const ET = "America/New_York";

  const fmtDay = (iso) => {
    if (!iso) return "—";
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: ET,
        weekday: "short",
        month: "short",
        day: "numeric",
      }).format(new Date(iso));
    } catch {
      return "—";
    }
  };

  const fmtTime = (ms) => {
    if (!ms) return "—";
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: ET,
        weekday: "short",
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(ms));
    } catch {
      return "—";
    }
  };

  /* "T12" reads better than "12th" on a leaderboard, so show ESPN's own
     label where there is one and fall back to a plain ordinal. */
  const ordinal = (n) => {
    if (n === null || n === undefined) return "—";
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  };

  const one = (n) => (Math.round(n * 10) / 10).toFixed(1);

  /* Win credit can be halves, thirds or fifths. Two decimals keeps a
     three-way split honest (0.33) instead of rounding it to 0.3. */
  const wins = (n) =>
    n % 1 === 0 ? String(n) : (Math.round(n * 100) / 100).toFixed(2).replace(/0$/, "");

  /* ------------------------------ state ----------------------------- */

  const S = {
    tab: "picks",
    me: null,
    adminPin: "",
    data: null,
    season: null,
    sched: null,
    choice: null,   // golfer id the user has tapped but not saved
    filter: "",
    dirty: false,
    busy: false,
  };

  async function api(path, body) {
    const res = await fetch(path, {
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    let payload = {};
    try {
      payload = await res.json();
    } catch {
      throw new Error("The server sent something unreadable. Try again.");
    }
    if (!res.ok || payload.ok === false) throw new Error(payload.error || "That didn't work.");
    return payload;
  }

  function toast(message, kind = "info") {
    const el = document.createElement("div");
    el.className = `banner ${kind}`;
    el.style.cssText =
      "position:fixed;left:50%;transform:translateX(-50%);bottom:22px;z-index:50;max-width:92vw;box-shadow:var(--shadow)";
    el.textContent = message;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function setSpin(on) {
    const b = $("#refreshBtn");
    if (b) b.classList.toggle("spin", on);
  }

  async function load({ quiet = false } = {}) {
    if (!quiet) setSpin(true);
    try {
      S.data = await api("/golf-api/state");
      S.choice = null;
      S.dirty = false;
      if (S.tab === "standings") S.season = await api("/golf-api/season");
      if (S.tab === "admin" && S.adminPin) S.sched = await api("/golf-api/schedule", { probe: true });
      render();
    } catch (err) {
      view.innerHTML = `<div class="banner bad">${esc(err.message)}</div>`;
    } finally {
      setSpin(false);
    }
  }

  /* ------------------------------ render ---------------------------- */

  function render() {
    const d = S.data;
    if (!d) return;

    $("#leagueName").textContent = "Pickem Golf";
    const ev = d.event;
    $("#subline").textContent = !ev
      ? "No tournament open"
      : ev.state === "live"
      ? `${ev.name} — under way`
      : ev.state === "final"
      ? `${ev.name} — final`
      : `${ev.name} — ${fmtDay(ev.start)}`;

    const age = d.feed && d.feed.at ? Math.round((Date.now() - d.feed.at) / 1000) : null;
    $("#feedStamp").textContent =
      d.feed && d.feed.error
        ? "Leaderboard feed unreachable — showing the last good data."
        : age === null
        ? "No leaderboard data yet."
        : `Leaderboard updated ${age < 60 ? `${age}s` : `${Math.round(age / 60)} min`} ago · via ESPN`;

    $("#eventJump").textContent = d.season ? `${d.season} PGA Tour` : "";

    const me = S.me && d.players.find((p) => p.id === S.me.playerId);
    $("#whoName").textContent = me ? me.name : "Sign in";

    if (S.tab === "picks") renderPicks();
    else if (S.tab === "live") renderLive();
    else if (S.tab === "standings") renderStandings();
    else renderAdmin();
  }

  /* ------------------------------ picks ----------------------------- */

  function renderPicks() {
    const d = S.data;

    if (!d.configured)
      return empty(
        "No season yet",
        "The commissioner hasn't chosen which tournaments count. That's the Commish tab."
      );

    if (!d.event)
      return empty(
        "No tournament open",
        "The commissioner hasn't pointed the league at this week's event yet."
      );

    const ev = d.event;
    const lock = d.lock;
    const me = S.me && d.players.find((p) => p.id === S.me.playerId);
    const mine = me ? d.picks[me.id] : null;
    const myUsed = (me && d.used[me.id]) || {};

    // The field is published the week of the tournament, not before.
    if (!ev.field.length) {
      return empty(
        ev.name,
        `The field hasn't been published yet — ESPN usually posts it the Monday or Tuesday of tournament week. Picks open as soon as it lands. First round ${fmtDay(
          ev.start
        )}.`
      );
    }

    const picked = d.players.filter((p) => d.picks[p.id]);
    const waiting = d.players.filter((p) => !d.picks[p.id]);

    const head = `
      <section class="section">
        <div class="section-head">
          <div>
            <p class="eyebrow">${lock.locked ? "Picks closed" : "This week"}</p>
            <h2>${esc(ev.name)}</h2>
          </div>
          <div class="row" style="gap:6px">
            ${ev.state === "live" ? `<span class="pill live">Under way</span>` : ""}
            ${lock.reopened ? `<span class="pill push">Reopened</span>` : ""}
            <span class="pill ${lock.locked ? "lock" : ""}">${
      lock.locked
        ? "Locked"
        : lock.lockAt
        ? `Locks ${fmtTime(lock.lockAt)}`
        : "Locks at the first tee"
    }</span>
          </div>
        </div>

        ${
          !lock.lockAt && !lock.locked
            ? `<p class="note">Tee times aren't out yet. Picks close the moment the first group goes off — or the moment play starts, whichever lands first.</p>`
            : ""
        }

        <div class="panel panel-pad">
          <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
            <div>
              <p class="eyebrow">Your pick</p>
              <strong class="display" style="font-size:24px">${
                mine && mine.golferName
                  ? esc(mine.golferName)
                  : mine && mine.hidden
                  ? "In — hidden until the first tee"
                  : S.choice
                  ? esc(nameOf(S.choice))
                  : me
                  ? "Not in yet"
                  : "Sign in to pick"
              }</strong>
            </div>
            ${
              me && !lock.locked
                ? `<button class="btn" id="saveBtn" ${S.dirty ? "" : "disabled"}>Save pick</button>`
                : ""
            }
          </div>
        </div>
      </section>`;

    const strip = `
      <section class="section">
        <div class="section-head"><div><p class="eyebrow">The league</p><h2>Who's in</h2></div></div>
        <div class="panel">
          <div>
            ${d.players
              .map((p) => {
                const e = d.picks[p.id];
                const label = !e
                  ? "—"
                  : e.hidden
                  ? "Picked"
                  : esc(e.golferName || "—");
                return `<div class="player-row">
                  ${avatarHtml(p, "sm")}
                  <div class="grow">
                    <strong>${esc(p.name)}</strong>
                    <div class="note" style="margin:0">${label}</div>
                  </div>
                  <span class="pill ${e ? "alive" : "out"}">${e ? "In" : "Waiting"}</span>
                </div>`;
              })
              .join("")}
          </div>
          ${
            !lock.locked && picked.length
              ? `<p class="note" style="padding:0 12px 12px;margin:0">Who's picked is public. What they picked stays hidden until the first tee.</p>`
              : ""
          }
        </div>
      </section>`;

    /* A golfer is burned only if it was spent on an *earlier* tournament.
       This week's own pick must stay selectable, or you couldn't change
       your mind and change it back. */
    const burned = {};
    for (const [gid, info] of Object.entries(myUsed)) {
      if (info.eventId !== ev.id) burned[gid] = info;
    }
    const usedCount = Object.keys(burned).length;
    const q = S.filter.trim().toLowerCase();
    const rows = ev.field.filter((g) => !q || g.name.toLowerCase().includes(q));

    const fieldSection = `
      <section class="section">
        <div class="section-head">
          <div>
            <p class="eyebrow">${ev.field.length} in the field${
      d.rank.count ? ", by world ranking" : ""
    }</p>
            <h2>Pick one</h2>
          </div>
          ${usedCount ? `<span class="pill">${usedCount} used this season</span>` : ""}
        </div>

        ${
          !d.rank.count
            ? `<div class="banner warn">World rankings didn't load, so the field is listed alphabetically. Use the search box.</div>`
            : ""
        }

        <div class="panel panel-pad" style="padding-bottom:8px">
          <div class="field" style="margin:0">
            <input id="golferFilter" type="search" placeholder="Search the field…" value="${esc(
              S.filter
            )}" autocomplete="off">
          </div>
        </div>

        <div class="panel" style="margin-top:10px">
          ${
            rows.length
              ? rows.map((g) => golferRow(g, burned, mine, lock)).join("")
              : `<p class="note" style="padding:16px">Nobody in this field matches "${esc(
                  S.filter
                )}".</p>`
          }
        </div>
      </section>`;

    view.innerHTML = head + strip + fieldSection;

    const filterEl = $("#golferFilter");
    if (filterEl) {
      filterEl.oninput = (e) => {
        S.filter = e.target.value;
        const pos = e.target.selectionStart;
        renderPicks();
        const again = $("#golferFilter");
        if (again) {
          again.focus();
          try {
            again.setSelectionRange(pos, pos);
          } catch {}
        }
      };
    }

    view.querySelectorAll("[data-golfer]").forEach((el) => {
      el.onclick = () => {
        if (!me) return toast("Sign in first — top right.", "warn");
        if (lock.locked) return toast("Picks are closed for this tournament.", "warn");
        const id = el.dataset.golfer;
        if (burned[id]) return toast(`You've already used ${nameOf(id)} this season.`, "warn");
        S.choice = id;
        S.dirty = true;
        renderPicks();
      };
    });

    const save = $("#saveBtn");
    if (save)
      save.onclick = async () => {
        if (!S.choice) return toast("Tap a golfer first.", "warn");
        save.disabled = true;
        try {
          await api("/golf-api/pick", {
            playerId: S.me.playerId,
            pin: S.me.pin,
            eventId: ev.id,
            golferId: S.choice,
          });
          toast("Pick saved.", "info");
          await load({ quiet: true });
        } catch (err) {
          toast(err.message, "bad");
          save.disabled = false;
        }
      };
  }

  function nameOf(id) {
    const ev = S.data && S.data.event;
    if (!ev) return "that golfer";
    const g = ev.field.find((f) => f.id === id);
    return g ? g.name : "that golfer";
  }

  function golferRow(g, burned, mine, lock) {
    const used = burned[g.id];
    const chosen = S.choice === g.id || (!S.choice && mine && mine.golferId === g.id);
    const live = g.place !== null;

    return `<div class="slate-row ${used ? "is-used" : ""} ${chosen ? "is-chosen" : ""}" ${
      used || lock.locked ? "" : `data-golfer="${esc(g.id)}"`
    } style="${used || lock.locked ? "" : "cursor:pointer"}">
      <span class="rank">${g.rank ? g.rank : "—"}</span>
      <div class="grow">
        <strong>${esc(g.name)}${g.amateur ? ' <span class="note">(a)</span>' : ""}</strong>
        ${
          used
            ? `<div class="note" style="margin:0">Used already this season</div>`
            : live
            ? `<div class="note" style="margin:0">${esc(g.posText || "")} · ${esc(
                String(g.scoreDisplay ?? "")
              )}</div>`
            : ""
        }
      </div>
      ${g.cut ? `<span class="pill loss">CUT</span>` : ""}
      ${chosen ? `<span class="pill win">Your pick</span>` : ""}
      ${used && !chosen ? `<span class="pill out">Used</span>` : ""}
    </div>`;
  }

  /* ------------------------------- live ----------------------------- */

  function renderLive() {
    const d = S.data;
    if (!d.event) return empty("Nothing live", "No tournament is open yet.");

    const ev = d.event;
    const lock = d.lock;

    if (!lock.locked && !d.places) {
      return empty(
        ev.name,
        `Picks are still open, so the board stays hidden. It opens at the first tee — ${
          lock.lockAt ? fmtTime(lock.lockAt) : fmtDay(ev.start)
        }.`
      );
    }

    const byId = {};
    for (const f of ev.field) byId[f.id] = f;

    const rows = d.players
      .map((p) => {
        const pick = d.picks[p.id];
        const g = pick && !pick.hidden ? byId[pick.golferId] : null;
        return { p, pick, g };
      })
      .sort((a, b) => {
        const av = a.g ? (a.g.cut ? 1e6 : a.g.place ?? 1e5) : 1e7;
        const bv = b.g ? (b.g.cut ? 1e6 : b.g.place ?? 1e5) : 1e7;
        return av - bv;
      });

    const inPlay = rows.filter((r) => r.g && !r.g.cut && r.g.place !== null);
    const best = inPlay.length ? Math.min(...inPlay.map((r) => r.g.place)) : null;
    const leaders = best === null ? [] : inPlay.filter((r) => r.g.place === best);

    const banner = leaders.length
      ? `<div class="banner ${ev.state === "final" ? "info" : ""}">
           <strong>${leaders.map((r) => esc(r.p.name)).join(" and ")}</strong>
           ${ev.state === "final" ? "took the week" : leaders.length > 1 ? "lead the week" : "leads the week"}
           — ${esc(leaders[0].g.posText || ordinal(best))}${
          leaders.length > 1 ? ", split" : ""
        }
         </div>`
      : "";

    view.innerHTML = `
      <section class="section">
        <div class="section-head">
          <div>
            <p class="eyebrow">${
              ev.state === "final" ? "Final" : ev.state === "live" ? "Live" : "Not started"
            }</p>
            <h2>${esc(ev.name)}</h2>
          </div>
          <button class="btn ghost" id="liveRefresh" style="padding:7px 12px">Refresh</button>
        </div>
        ${banner}
        <div class="panel">
          ${rows.map((r) => liveRow(r, best)).join("")}
        </div>
        <p class="note">Missed cut counts as one spot behind the whole field${
          d.places ? ` — ${d.places.mcPlace}${ordinalSuffixNote(d.places.mcPlace)} here` : ""
        }.</p>
      </section>`;

    const rb = $("#liveRefresh");
    if (rb) rb.onclick = () => load();
  }

  function ordinalSuffixNote(n) {
    const o = ordinal(n);
    return o.replace(String(n), "");
  }

  function liveRow({ p, pick, g }, best) {
    const leading = g && !g.cut && g.place !== null && g.place === best;
    const tone = !g ? "" : g.cut ? "result-loss" : leading ? "result-win" : "";

    let detail = "Hasn't picked";
    if (pick && pick.hidden) detail = "Pick hidden until the first tee";
    else if (pick && !g) detail = `${pick.golferName || "Pick"} — not in this field`;
    else if (g) detail = g.name;

    return `<div class="leader ${tone}">
      ${avatarHtml(p, "sm")}
      <div class="grow">
        <strong>${esc(p.name)}</strong>
        <div class="note" style="margin:0">${esc(detail)}</div>
      </div>
      <div style="text-align:right;min-width:92px">
        <strong class="display" style="font-size:20px">${
          g ? esc(g.cut ? "CUT" : g.posText || "—") : "—"
        }</strong>
        <div class="note" style="margin:0">${
          g
            ? `${esc(String(g.scoreDisplay ?? ""))}${
                g.thru !== null && g.thru !== undefined && !g.cut
                  ? ` · ${g.thru === 18 ? "F" : `thru ${g.thru}`}`
                  : ""
              }`
            : ""
        }</div>
      </div>
    </div>`;
  }

  /* ------------------------------ season ---------------------------- */

  function renderStandings() {
    const s = S.season;
    if (!s) {
      view.innerHTML = `<p class="skel">Loading the season…</p>`;
      api("/golf-api/season")
        .then((r) => {
          S.season = r;
          renderStandings();
        })
        .catch((err) => {
          view.innerHTML = `<div class="banner bad">${esc(err.message)}</div>`;
        });
      return;
    }

    const done = s.weeks.filter((w) => w.complete);

    const table = `
      <section class="section">
        <div class="section-head">
          <div><p class="eyebrow">${done.length} of ${s.weeks.length} complete</p><h2>Season standings</h2></div>
        </div>
        <div class="panel table-wrap">
          <table>
            <thead><tr>
              <th>Player</th><th class="num">Wins</th><th class="num">Avg place</th>
              <th class="num">Best</th>
            </tr></thead>
            <tbody>
              ${s.standings
                .map(
                  (t) => `<tr>
                    <td><div class="name-cell">${avatarHtml(
                      playerById(t.playerId),
                      "sm"
                    )}<span>${esc(t.name)}</span>${
                    t.defaults ? `<span class="pill out">${t.defaults} default${
                      t.defaults > 1 ? "s" : ""
                    }</span>` : ""
                  }</div></td>
                    <td class="num"><strong>${wins(t.wins)}</strong></td>
                    <td class="num">${t.avgPlace === null ? "—" : one(t.avgPlace)}</td>
                    <td class="num">${t.best === null ? "—" : ordinal(t.best)}</td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>
        <p class="note">A tied week splits — two players tied is half a win each. Miss a week and you inherit the worst placement anyone recorded, which counts against your average but wins nothing.</p>
      </section>`;

    const winners = `
      <section class="section">
        <div class="section-head"><div><p class="eyebrow">Week by week</p><h2>Weekly winners</h2></div></div>
        <div class="panel">
          ${
            done.length
              ? done
                  .slice()
                  .reverse()
                  .map((w) => {
                    const won = w.rows.filter((r) => r.win > 0);
                    return `<div class="slate-row">
                      <div class="grow">
                        <strong>${esc(w.name)}</strong>
                        <div class="note" style="margin:0">${fmtDay(w.start)}</div>
                      </div>
                      <div style="text-align:right">
                        ${
                          won.length
                            ? won
                                .map(
                                  (r) =>
                                    `<div><strong>${esc(r.name)}</strong> <span class="note">${esc(
                                      r.pick || "—"
                                    )} · ${esc(r.posText || ordinal(r.place))}</span></div>`
                                )
                                .join("")
                            : `<span class="note">No winner recorded</span>`
                        }
                      </div>
                    </div>`;
                  })
                  .join("")
              : `<p class="note" style="padding:16px">No tournament has finished yet.</p>`
          }
        </div>
      </section>`;

    const earned = `
      <section class="section">
        <div class="section-head"><div><p class="eyebrow">Money</p><h2>Earned status</h2></div></div>
        <div class="panel panel-pad">
          <p class="note" style="margin:0">Waiting on the point values — send them over and this fills in, same chart as the football side.</p>
          ${
            (s.payouts || []).length
              ? `<div style="margin-top:12px">${s.payouts
                  .map(
                    (p) =>
                      `<div class="chart-row"><span class="chart-name">${esc(
                        (playerById(p.playerId) || {}).name || p.playerId
                      )}</span><span class="chart-val pos">+${p.amount}</span> <span class="note">${esc(
                        p.note
                      )}</span></div>`
                  )
                  .join("")}</div>`
              : ""
          }
        </div>
      </section>`;

    view.innerHTML = table + winners + earned;
  }

  function playerById(id) {
    return (S.data && S.data.players.find((p) => p.id === id)) || null;
  }

  /* ------------------------------ commish --------------------------- */

  function renderAdmin() {
    if (!S.adminPin) {
      view.innerHTML = `
        <section class="section">
          <div class="section-head"><div><p class="eyebrow">Commissioner</p><h2>Sign in</h2></div></div>
          <div class="panel panel-pad">
            <div class="field"><label for="aPin">Commissioner PIN</label>
              <input id="aPin" type="tel" inputmode="numeric" maxlength="8" placeholder="••••"></div>
            <button class="btn wide" id="aGo">Unlock</button>
            <p class="note">Same PIN as the football league.</p>
          </div>
        </section>`;
      $("#aGo").onclick = async () => {
        const pin = $("#aPin").value.trim();
        try {
          await api("/golf-api/admin", { adminPin: pin, action: "refresh" });
          S.adminPin = pin;
          S.sched = await api("/golf-api/schedule", { probe: true });
          render();
        } catch (err) {
          toast(err.message, "bad");
        }
      };
      return;
    }

    if (!S.sched) {
      view.innerHTML = `<p class="skel">Loading the ${S.data.season} schedule…</p>`;
      api("/golf-api/schedule", { probe: true })
        .then((r) => {
          S.sched = r;
          renderAdmin();
        })
        .catch((err) => {
          view.innerHTML = `<div class="banner bad">${esc(err.message)}</div>`;
        });
      return;
    }

    const d = S.data;
    const sched = S.sched;
    const onIds = sched.events.filter((e) => e.on).map((e) => e.id);

    const slateSection = `
      <section class="section">
        <div class="section-head">
          <div><p class="eyebrow">${sched.events.length} events · ${onIds.length} selected</p>
          <h2>${sched.season} schedule</h2></div>
          <button class="btn" id="saveSlate">Save slate</button>
        </div>
        ${
          sched.error
            ? `<div class="banner warn">Couldn't refresh the schedule from ESPN — showing the last copy.</div>`
            : ""
        }
        <div class="panel">
          ${sched.events
            .map(
              (e) => `<label class="slate-row ${e.team ? "is-used" : ""}">
              <input type="checkbox" class="slateBox" value="${esc(e.id)}" ${
                e.on ? "checked" : ""
              } ${e.team ? "disabled" : ""}>
              <div class="grow">
                <strong>${esc(e.name)}</strong>
                <div class="note" style="margin:0">${fmtDay(e.start)}${
                e.team ? " · team event, no individual finish" : ""
              }</div>
              </div>
              ${e.major ? `<span class="pill">Major</span>` : ""}
            </label>`
            )
            .join("")}
        </div>
      </section>`;

    const current = `
      <section class="section">
        <div class="section-head"><div><p class="eyebrow">Now playing</p><h2>Current tournament</h2></div></div>
        <div class="panel panel-pad" style="display:flex;flex-direction:column;gap:12px">
          <div class="field" style="margin:0">
            <label for="curPick">Make this the current tournament</label>
            <select id="curPick">
              <option value="">— none —</option>
              ${sched.events
                .filter((e) => e.on)
                .map(
                  (e) =>
                    `<option value="${esc(e.id)}" ${
                      e.id === sched.currentEvent ? "selected" : ""
                    }>${esc(e.name)} — ${fmtDay(e.start)}</option>`
                )
                .join("")}
            </select>
          </div>
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <button class="btn" id="setCur">Set current</button>
            ${
              d.event
                ? `<button class="btn ghost" id="reopenBtn">${
                    d.lock.reopened ? "Re-lock picks" : "Reopen picks"
                  }</button>`
                : ""
            }
            <button class="btn ghost" id="forceRefresh">Refresh leaderboard</button>
          </div>
          ${
            d.lock && d.lock.reopened
              ? `<div class="banner warn">Picks are reopened — they will stay open until you re-lock them.</div>`
              : ""
          }
        </div>
      </section>`;

    const pickFor = d.event
      ? `<section class="section">
          <div class="section-head"><div><p class="eyebrow">${esc(
            d.event.name
          )}</p><h2>Pick for a player</h2></div></div>
          <div class="panel panel-pad" style="display:flex;flex-direction:column;gap:12px">
            <div class="field" style="margin:0"><label for="pfPlayer">Player</label>
              <select id="pfPlayer">${d.players
                .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
                .join("")}</select></div>
            <div class="field" style="margin:0"><label for="pfGolfer">Golfer</label>
              <select id="pfGolfer">
                <option value="">— choose —</option>
                ${d.event.field
                  .map(
                    (g) =>
                      `<option value="${esc(g.id)}">${esc(g.name)}${
                        g.rank ? ` (${g.rank})` : ""
                      }</option>`
                  )
                  .join("")}
              </select></div>
            <div class="row" style="gap:8px">
              <button class="btn" id="pfGo">Save their pick</button>
              <button class="btn danger" id="pfClear">Clear their pick</button>
            </div>
            <p class="note">This ignores the lock but still refuses a golfer they've already used.</p>
          </div>
        </section>`
      : "";

    const roster = `
      <section class="section">
        <div class="section-head"><div><p class="eyebrow">Roster</p><h2>Who plays golf</h2></div></div>
        <div class="panel">
          ${d.players
            .map(
              (p) => `<div class="player-row">
              ${avatarHtml(p, "sm")}
              <div class="grow"><strong>${esc(p.name)}</strong>
                <div class="note" style="margin:0">${p.hasPin ? "PIN set" : "No PIN yet"}</div></div>
              <button class="btn ghost golfOut" data-player="${esc(
                p.id
              )}" style="padding:6px 11px">Remove</button>
            </div>`
            )
            .join("")}
        </div>
        <p class="note">Add someone back by their name on the football side's Commish tab, then flag them here.</p>
      </section>`;

    view.innerHTML = slateSection + current + pickFor + roster;

    $("#saveSlate").onclick = async (e) => {
      e.target.disabled = true;
      const ids = [...view.querySelectorAll(".slateBox")]
        .filter((b) => b.checked)
        .map((b) => b.value);
      try {
        await api("/golf-api/admin", { adminPin: S.adminPin, action: "setSlate", events: ids });
        toast(`Slate saved — ${ids.length} tournaments.`, "info");
        S.sched = await api("/golf-api/schedule", { probe: true });
        await load({ quiet: true });
      } catch (err) {
        toast(err.message, "bad");
      } finally {
        e.target.disabled = false;
      }
    };

    $("#setCur").onclick = async () => {
      try {
        await api("/golf-api/admin", {
          adminPin: S.adminPin,
          action: "setCurrentEvent",
          eventId: $("#curPick").value,
        });
        S.sched = await api("/golf-api/schedule", { probe: true });
        await load({ quiet: true });
        toast("Current tournament set.", "info");
      } catch (err) {
        toast(err.message, "bad");
      }
    };

    const reopen = $("#reopenBtn");
    if (reopen)
      reopen.onclick = async () => {
        try {
          await api("/golf-api/admin", {
            adminPin: S.adminPin,
            action: "setReopened",
            eventId: d.event.id,
            on: !d.lock.reopened,
          });
          await load({ quiet: true });
        } catch (err) {
          toast(err.message, "bad");
        }
      };

    $("#forceRefresh").onclick = async () => {
      try {
        await api("/golf-api/admin", { adminPin: S.adminPin, action: "refresh" });
        await load();
        toast("Leaderboard refreshed.", "info");
      } catch (err) {
        toast(err.message, "bad");
      }
    };

    const pfGo = $("#pfGo");
    if (pfGo)
      pfGo.onclick = async () => {
        try {
          await api("/golf-api/admin", {
            adminPin: S.adminPin,
            action: "pickFor",
            eventId: d.event.id,
            playerId: $("#pfPlayer").value,
            golferId: $("#pfGolfer").value,
          });
          await load({ quiet: true });
          toast("Pick saved.", "info");
        } catch (err) {
          toast(err.message, "bad");
        }
      };

    const pfClear = $("#pfClear");
    if (pfClear)
      pfClear.onclick = async () => {
        try {
          await api("/golf-api/admin", {
            adminPin: S.adminPin,
            action: "clearPick",
            eventId: d.event.id,
            playerId: $("#pfPlayer").value,
          });
          await load({ quiet: true });
          toast("Pick cleared.", "info");
        } catch (err) {
          toast(err.message, "bad");
        }
      };

    view.querySelectorAll(".golfOut").forEach((b) => {
      b.onclick = async () => {
        try {
          await api("/golf-api/admin", {
            adminPin: S.adminPin,
            action: "setGolfIn",
            playerId: b.dataset.player,
            on: false,
          });
          await load({ quiet: true });
        } catch (err) {
          toast(err.message, "bad");
        }
      };
    });
  }

  /* ------------------------------ sign in --------------------------- */

  function openSignIn() {
    const d = S.data;
    if (!d || !d.players.length) return;

    const host = $("#modalHost");
    host.innerHTML = `
      <div class="modal-back" id="mBack">
        <div class="modal" role="dialog" aria-modal="true">
          <h3 class="display" style="margin:0 0 4px">Sign in</h3>
          <p class="note">Same name and PIN as the football league.</p>
          <div class="field"><label for="mWho">You are</label>
            <select id="mWho">${d.players
              .map(
                (p) =>
                  `<option value="${esc(p.id)}" ${
                    S.me && S.me.playerId === p.id ? "selected" : ""
                  }>${esc(p.name)}</option>`
              )
              .join("")}</select></div>
          <div class="field"><label for="mPin">PIN</label>
            <input id="mPin" type="tel" inputmode="numeric" maxlength="8" placeholder="••••"></div>
          <div class="row" style="gap:8px;justify-content:flex-end">
            <button class="btn ghost" id="mCancel">Cancel</button>
            <button class="btn" id="mGo">Sign in</button>
          </div>
        </div>
      </div>`;

    const close = () => (host.innerHTML = "");
    $("#mCancel").onclick = close;
    $("#mBack").onclick = (e) => {
      if (e.target.id === "mBack") close();
    };
    $("#mGo").onclick = async () => {
      const playerId = $("#mWho").value;
      const pin = $("#mPin").value.trim();
      try {
        await api("/api/login", { playerId, pin });
        S.me = { playerId, pin };
        try {
          localStorage.setItem("pickem.me", JSON.stringify(S.me));
        } catch {}
        close();
        await load({ quiet: true });
        toast("Signed in.", "info");
      } catch (err) {
        toast(err.message, "bad");
      }
    };
    $("#mPin").focus();
  }

  /* ------------------------------- bits ----------------------------- */

  function empty(title, body) {
    view.innerHTML = `
      <section class="section">
        <div class="section-head"><div><p class="eyebrow">Pickem Golf</p><h2>${esc(
          title
        )}</h2></div></div>
        <div class="panel panel-pad"><p class="note" style="margin:0">${esc(body)}</p></div>
      </section>`;
  }

  /* ------------------------------- boot ----------------------------- */

  function syncTabs() {
    document.querySelectorAll(".tab").forEach((t) => {
      t.setAttribute("aria-selected", String(t.dataset.tab === S.tab));
    });
  }

  document.querySelectorAll(".tab").forEach((t) => {
    t.onclick = () => {
      if (S.dirty && S.tab === "picks" && !confirm("You haven't saved your pick. Leave this tab?"))
        return;
      S.tab = t.dataset.tab;
      syncTabs();
      if (S.tab === "standings") S.season = null;
      render();
    };
  });

  $("#whoBtn").onclick = openSignIn;
  $("#refreshBtn").onclick = () => {
    S.season = null;
    load();
  };
  $("#themeBtn").onclick = () => {
    const light = document.documentElement.getAttribute("data-theme") === "light";
    if (light) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", "light");
    try {
      localStorage.setItem("pickem.theme", light ? "" : "light");
    } catch {}
  };

  try {
    const saved = localStorage.getItem("pickem.theme");
    if (saved) document.documentElement.setAttribute("data-theme", saved);
    const me = localStorage.getItem("pickem.me");
    if (me) S.me = JSON.parse(me);
  } catch {}

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) load({ quiet: true });
  });

  syncTabs();
  load();

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
  }
})();
