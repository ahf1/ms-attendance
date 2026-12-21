/* Nordic Attendance: offline-first attendance that syncs to a Google Sheet.
 *
 * Data model: the "Attendance Log" tab is append-only. Each row is one tap:
 *   A Entry ID | B Entered At | C Practice Date | D Skier | E Status | F Note | G Coach | H Based On
 *   | I No Bus To | J No Bus From
 * Status is P / A / blank. "No Bus To/From" is "N" when the athlete won't ride
 * that bus; blank means they ride (the default).
 * "Based On" lists the entry IDs this coach was looking at when they tapped.
 * For a skier on a date, the "heads" are entries no later entry is based on.
 * One head (or several that agree) = settled. Heads that disagree = two coaches
 * changed it without seeing each other's change (e.g. both offline): shown
 * under "Review differences" until someone picks one.
 *
 * The "Events" tab is also append-only, one row per save; the latest row for a
 * date is that day's event:
 *   A Entry ID | B Entered At | C Date | D Event Name | E Type | F Location | G Coach
 *
 * Roster: A First Name | B Last Initial | C Group | D Level (HS / MS; blank = MS).
 */
(function () {
  "use strict";
  var C = window.APP_CONFIG;
  var SCOPE = "https://www.googleapis.com/auth/spreadsheets openid email";
  var API = "https://sheets.googleapis.com/v4/spreadsheets/";
  var EVENTS = C.EVENTS_SHEET || "Events";
  var TYPES = ["Practice", "Race", "Other"];

  // ---------- storage ----------
  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem("att:" + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem("att:" + k, JSON.stringify(v)); } catch (e) {} }
  };
  var roster = LS.get("roster", []);     // [{key, name, group, level}]
  var entries = LS.get("entries", []);   // attendance rows from the sheet
  var queue = LS.get("queue", []);       // attendance entries not yet in the sheet
  var events = LS.get("events", []);     // event rows from the sheet
  var evQueue = LS.get("evQueue", []);   // event saves not yet in the sheet
  var email = LS.get("email", "");
  var lastSync = LS.get("lastSync", 0);
  var level = LS.get("level", "All");    // list filter: All / MS / HS
  var token = null, tokenExp = 0, tokenClient = null, gisLoading = null;
  var date = today(), noteOpen = {}, busy = false, needSignIn = !email, netOk = navigator.onLine;
  var evError = "";
  var $ = function (id) { return document.getElementById(id); };

  // ---------- helpers ----------
  function pad(n) { return String(n).padStart(2, "0"); }
  function fmt(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function today() { return fmt(new Date()); }
  function shift(n) { var p = date.split("-").map(Number); date = fmt(new Date(p[0], p[1] - 1, p[2] + n)); setDate(); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function online() { return navigator.onLine && netOk; }
  function short(e) { return e ? String(e).split("@")[0] : "unknown"; }
  function when(iso) { var d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); }
  function dayLabel(d) { var p = d.split("-").map(Number); return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }); }
  function lvl(s) { return s.level || "MS"; }
  function inLevel(s, l) { return l === "All" || lvl(s) === l; }
  function el(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  function mk(cls, txt, fn) { var b = el("button", cls, txt); b.type = "button"; b.onclick = fn; return b; }
  function dedupe(list) { var seen = {}; return list.filter(function (e) { if (seen[e.id]) return false; seen[e.id] = 1; return true; }); }

  // ---------- conflict logic ----------
  var BLANK = { status: "", note: "", busTo: "", busFrom: "" };
  function same(a, b) {
    return (a.status || "") === (b.status || "") && (a.note || "") === (b.note || "") &&
      (a.busTo || "") === (b.busTo || "") && (a.busFrom || "") === (b.busFrom || "");
  }
  function allEntries() { return dedupe(entries.concat(queue)); }
  function stateFor(d, skier, all) {
    var list = (all || allEntries()).filter(function (e) { return e.date === d && e.skier === skier; });
    if (!list.length) return null;
    var based = {};
    list.forEach(function (e) { (e.basedOn || "").split(",").forEach(function (b) { if (b) based[b] = 1; }); });
    var heads = list.filter(function (e) { return !based[e.id]; });
    if (!heads.length) heads = list.slice(-1);
    heads.sort(function (a, b) { return a.at < b.at ? -1 : 1; });
    var top = heads[heads.length - 1];
    return {
      status: top.status || "", note: top.note || "", busTo: top.busTo || "", busFrom: top.busFrom || "",
      heads: heads, conflict: heads.some(function (h) { return !same(h, top); }),
      pending: queue.some(function (q) { return q.date === d && q.skier === skier; }),
      pendingSince: queue.filter(function (q) { return q.date === d && q.skier === skier; })
        .reduce(function (m, q) { var t = Date.parse(q.at) || 0; return m && m < t ? m : t; }, 0)
    };
  }
  function conflicts() {
    var all = allEntries(), keys = {}, out = [];
    all.forEach(function (e) { keys[e.date + "|" + e.skier] = [e.date, e.skier]; });
    Object.keys(keys).sort().forEach(function (k) {
      var s = stateFor(keys[k][0], keys[k][1], all);
      if (s && s.conflict) out.push({ date: keys[k][0], skier: keys[k][1], heads: s.heads });
    });
    return out;
  }

  // ---------- editing ----------
  function record(skier, v, basedOnHeads, d) {
    var e = {
      id: uid(), at: new Date().toISOString(), date: d || date, skier: skier,
      status: v.status || "", note: v.note || "", coach: email || "unknown",
      basedOn: basedOnHeads.map(function (h) { return h.id; }).join(","),
      busTo: v.busTo || "", busFrom: v.busFrom || ""
    };
    queue.push(e); LS.set("queue", queue);
    render(); sync();
  }
  function edit(skier, patch) {
    var s = stateFor(date, skier), v = {};
    ["status", "note", "busTo", "busFrom"].forEach(function (k) { v[k] = k in patch ? patch[k] : (s ? s[k] : ""); });
    if (!(s && s.conflict) && same(v, s || BLANK)) return;
    record(skier, v, s ? s.heads : []);
  }

  // ---------- events ----------
  function eventFor(d) {
    var list = dedupe(events.concat(evQueue)).filter(function (e) { return e.date === d; });
    list.sort(function (a, b) { return a.at < b.at ? -1 : 1; });
    return list[list.length - 1] || null;
  }
  function saveEvent(d, name, type, loc) {
    var cur = eventFor(d) || {};
    if ((cur.name || "") === name && (cur.type || "") === type && (cur.location || "") === loc) return;
    evQueue.push({ id: uid(), at: new Date().toISOString(), date: d, name: name, type: type, location: loc, coach: email || "unknown" });
    LS.set("evQueue", evQueue);
    render(); sync();
  }
  function eventText(ev) {
    if (!ev || !(ev.name || ev.type || ev.location)) return "";
    return [ev.type, ev.name, ev.location ? "@ " + ev.location : ""].filter(Boolean).join(" · ");
  }

  // ---------- Google sign-in ----------
  function loadGis() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    if (gisLoading) return gisLoading;
    gisLoading = new Promise(function (res, rej) {
      var s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client"; s.async = true;
      s.onload = res; s.onerror = function () { gisLoading = null; rej(new Error("gis")); };
      document.head.appendChild(s);
    });
    return gisLoading;
  }
  // Sign-in has to start inside a tap (iPhones block the Google window otherwise), so the
  // token client is set up as soon as Google's script loads; a tap can then ask for a token
  // straight away instead of after an async step.
  var authPending = false, lastAutoAuth = 0;
  function initClient() {
    if (tokenClient || !(window.google && google.accounts && google.accounts.oauth2)) return tokenClient;
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: C.CLIENT_ID, scope: SCOPE,
      callback: function (r) {
        authPending = false;
        if (r && r.access_token) {
          token = r.access_token; tokenExp = Date.now() + (r.expires_in - 120) * 1000; needSignIn = false;
          whoAmI().then(sync);
        } else { needSignIn = true; render(); }
      },
      error_callback: function () { authPending = false; needSignIn = !haveToken(); render(); }
    });
    return tokenClient;
  }
  function requestToken() {
    authPending = true;
    tokenClient.requestAccessToken({ prompt: email ? "" : "select_account", login_hint: email || undefined });
  }
  function signIn() {
    if (!online()) { render(); return; }
    if (initClient()) { requestToken(); return; }
    loadGis().then(function () { if (initClient()) requestToken(); })
      .catch(function () { netOk = false; render(); });
  }
  // Improvement 1: reconnect on the coach's next tap. Google sign-in lasts about an hour and
  // can only be renewed during a tap, so any tap (Present, Absent, a bus button, the date
  // arrows...) renews it when it has expired or is about to. Google's window usually opens
  // and closes by itself. Tried at most once a minute so a declined sign-in doesn't nag.
  var RENEW_BEFORE_MS = 5 * 60 * 1000, AUTO_GAP_MS = 60 * 1000;
  function autoReconnect(e) {
    if (!email || authPending || !online()) return;          // first sign-in stays a deliberate tap
    if (haveToken() && tokenExp - Date.now() > RENEW_BEFORE_MS) return;
    if (Date.now() - lastAutoAuth < AUTO_GAP_MS) return;
    var t = e.target;
    if (!t || !t.closest || !t.closest("button, input, select, label")) return;
    if (t.closest("#alert, #signout, #refresh")) return;     // these sign in on their own
    if (!initClient()) { loadGis().then(initClient).catch(function () {}); return; }
    lastAutoAuth = Date.now();
    requestToken();
  }
  function haveToken() { return token && Date.now() < tokenExp; }
  function whoAmI() {
    return fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: "Bearer " + token } })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (j) {
        if (j.email) {
          email = j.email; LS.set("email", email);
          queue.forEach(function (q) { if (q.coach === "unknown") q.coach = email; }); LS.set("queue", queue);
          evQueue.forEach(function (q) { if (q.coach === "unknown") q.coach = email; }); LS.set("evQueue", evQueue);
        }
      }).catch(function () {});
  }

  // ---------- Sheets API ----------
  function api(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ Authorization: "Bearer " + token, "Content-Type": "application/json" }, opts.headers || {});
    return fetch(API + path, opts).then(function (r) {
      if (r.status === 401) { token = null; needSignIn = true; throw new Error("auth"); }
      if (!r.ok) return r.text().then(function (t) { throw new Error("api " + r.status + " " + t.slice(0, 200)); });
      return r.json();
    }, function (e) { netOk = false; throw e; }).then(function (j) { netOk = true; return j; });
  }
  function rng(id, range) { return id + "/values/" + encodeURIComponent(range); }
  function append(range, rows) {
    return api(rng(C.LOG_SPREADSHEET_ID, range) + ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS",
      { method: "POST", body: JSON.stringify({ values: rows }) });
  }
  // Event problems (e.g. the Events tab doesn't exist yet) must never block attendance.
  function softEvents(e) {
    if (e && (e.message === "auth" || !online())) throw e;
    evError = "Event details can't sync: the sheet needs an \"" + EVENTS + "\" tab.";
    console.warn(e);
    return null;
  }

  function pull() {
    return Promise.all([
      api(rng(C.ROSTER_SPREADSHEET_ID, C.ROSTER_RANGE)),
      api(rng(C.LOG_SPREADSHEET_ID, "'" + C.LOG_SHEET + "'!A2:J")),
      api(rng(C.LOG_SPREADSHEET_ID, "'" + EVENTS + "'!A2:G")).catch(softEvents)
    ]).then(function (res) {
      var r = (res[0].values || []).filter(function (x) { return x[0]; }).map(function (x) {
        var first = String(x[0]).trim(), ini = String(x[1] || "").trim().charAt(0).toUpperCase();
        var name = first + (ini ? " " + ini + "." : "");
        var l = String(x[3] || "").trim().toUpperCase().charAt(0) === "H" ? "HS" : "MS";
        return { key: name, name: name, group: x[2] || "", level: l };
      });
      r.sort(function (a, b) { return a.name.localeCompare(b.name); });
      if (r.length) { roster = r; LS.set("roster", roster); }
      entries = (res[1].values || []).filter(function (x) { return x[0]; }).map(function (x) {
        return { id: x[0], at: x[1] || "", date: x[2] || "", skier: x[3] || "", status: x[4] || "", note: x[5] || "",
          coach: x[6] || "", basedOn: x[7] || "", busTo: x[8] || "", busFrom: x[9] || "" };
      });
      LS.set("entries", entries);
      var have = {}; entries.forEach(function (e) { have[e.id] = 1; });
      queue = queue.filter(function (q) { return !have[q.id]; }); LS.set("queue", queue);
      if (res[2]) {
        evError = "";
        events = (res[2].values || []).filter(function (x) { return x[0]; }).map(function (x) {
          return { id: x[0], at: x[1] || "", date: x[2] || "", name: x[3] || "", type: x[4] || "", location: x[5] || "", coach: x[6] || "" };
        });
        LS.set("events", events);
        var haveEv = {}; events.forEach(function (e) { haveEv[e.id] = 1; });
        evQueue = evQueue.filter(function (q) { return !haveEv[q.id]; }); LS.set("evQueue", evQueue);
      }
    });
  }
  function push() {
    if (!queue.length) return Promise.resolve();
    var batch = queue.slice();
    var rows = batch.map(function (e) { return [e.id, e.at, e.date, e.skier, e.status, e.note, e.coach, e.basedOn, e.busTo || "", e.busFrom || ""]; });
    return append("'" + C.LOG_SHEET + "'!A:J", rows).then(function () {
      var ids = {}; batch.forEach(function (b) { ids[b.id] = 1; });
      entries = entries.concat(batch); LS.set("entries", entries);
      queue = queue.filter(function (q) { return !ids[q.id]; }); LS.set("queue", queue);
    });
  }
  function pushEvents() {
    if (!evQueue.length) return Promise.resolve();
    var batch = evQueue.slice();
    var rows = batch.map(function (e) { return [e.id, e.at, e.date, e.name, e.type, e.location, e.coach]; });
    return append("'" + EVENTS + "'!A:G", rows).then(function () {
      var ids = {}; batch.forEach(function (b) { ids[b.id] = 1; });
      events = events.concat(batch); LS.set("events", events);
      evQueue = evQueue.filter(function (q) { return !ids[q.id]; }); LS.set("evQueue", evQueue);
    }).catch(softEvents);
  }
  function sync() {
    if (busy) return;
    if (!navigator.onLine) { render(); return; }
    if (!haveToken()) { needSignIn = true; render(); return; }
    busy = true; render();
    var ok = false;
    push().then(pushEvents).then(pull).then(function () {
      lastSync = Date.now(); LS.set("lastSync", lastSync); netOk = true; ok = true;
    }).catch(function (e) { console.warn(e); })
      .then(function () {
        busy = false; render();
        var c = conflicts();
        if (c.length && !$("dlg").open && !$("sum").open && !reviewShownFor[c.length]) { reviewShownFor[c.length] = 1; openReview(); }
        // Something was tapped while this sync ran: send it now rather than at the next poll.
        if (ok && (queue.length || evQueue.length) && haveToken() && online() && !evError) setTimeout(sync, 0);
      });
  }
  var reviewShownFor = {};

  // ---------- day data ----------
  // Rows for one date, limited to a level (All / MS / HS).
  function dayRows(d, l) {
    var all = allEntries();
    return roster.filter(function (s) { return inLevel(s, l); }).map(function (s) {
      var st = stateFor(d, s.key, all);
      return { s: s, st: st, status: st ? st.status : "", busTo: !(st && st.busTo === "N"), busFrom: !(st && st.busFrom === "N") };
    });
  }
  function tally(rows) {
    var t = { total: rows.length, P: 0, A: 0, U: 0, noTo: 0, noFrom: 0 };
    rows.forEach(function (r) {
      if (r.status === "P") { t.P++; if (!r.busTo) t.noTo++; if (!r.busFrom) t.noFrom++; }
      else if (r.status === "A") t.A++; else t.U++;
    });
    t.busTo = t.P - t.noTo; t.busFrom = t.P - t.noFrom;
    return t;
  }

  // ---------- rendering ----------
  function setStatus() {
    var a = $("alert"), s = $("status"), n = queue.length + evQueue.length, send = n ? n + " to send" : "";
    var taps = n + (n === 1 ? " tap" : " taps");
    a.className = ""; a.onclick = null; a.hidden = true; s.hidden = true;
    if (!online()) {
      a.hidden = false; a.className = "offline";
      a.textContent = n ? "OFFLINE – " + taps + " saved on this phone, will send when there's signal" : "OFFLINE – saved on this phone";
    } else if (needSignIn || !haveToken()) {
      a.hidden = false; a.onclick = signIn;
      if (n) { // Improvement 2: taps are waiting and can't go until someone signs back in
        a.className = "unsent";
        a.textContent = "⚠ " + taps + " NOT SENT – tap here to send";
      } else {
        a.className = "signin";
        a.textContent = email ? "Tap to reconnect" : "Tap to sign in with Google";
      }
    } else if (n && anyStuck()) {
      a.hidden = false; a.className = "unsent";
      a.textContent = "⚠ " + taps + " not sent – tap here to retry";
      a.onclick = function () { netOk = true; evError = ""; sync(); };
    } else {
      s.hidden = false;
      s.textContent = "✓ Online · synced " + (lastSync ? new Date(lastSync).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "") + (send && anyStuck() ? " · " + send : "");
    }
    s.parentNode.hidden = s.hidden && !evError; // no empty strip under the header
  }
  function setTally(t) {
    var c = $("count"); c.innerHTML = "";
    if (!t) return;
    [["tp", t.P, "Present"], ["ta", t.A, "Absent"], ["tu", t.U, "Unmarked"]].forEach(function (x) {
      var sp = el("span", x[0]); sp.appendChild(el("b", null, String(x[1]))); sp.appendChild(el("small", null, x[2])); c.appendChild(sp);
    });
  }
  function setLevelButtons(box, cur, fn) {
    box.innerHTML = "";
    ["All", "MS", "HS"].forEach(function (l) {
      var b = mk(l === cur ? "on" : "", l, function () { fn(l); });
      b.setAttribute("aria-pressed", l === cur ? "true" : "false");
      box.appendChild(b);
    });
  }
  // "Not sent" is shown only when it means something: offline, signed out, or stuck for a
  // while. Online, taps send within a second, and flashing it on every tap was distracting.
  var STUCK_MS = 20000;
  function unsent(st) {
    if (!st || !st.pending) return false;
    return !online() || needSignIn || !haveToken() || Date.now() - st.pendingSince > STUCK_MS;
  }
  function anyStuck() {
    var now = Date.now();
    return queue.concat(evQueue).some(function (q) { return now - (Date.parse(q.at) || now) > STUCK_MS; });
  }
  // One cached element per athlete; it's rebuilt only when what it shows has changed, so
  // background syncs don't touch the page (rebuilding it interrupted scrolling).
  var nodes = {};
  function skierNode(r) {
    var s = r.s, st = r.st, status = r.status;
    var sig = JSON.stringify([date, s.name, lvl(s), s.group, status, st ? st.note : "", r.busTo, r.busFrom,
      !!(st && st.conflict), unsent(st), !!noteOpen[s.key]]);
    var c = nodes[s.key];
    if (c && c.sig === sig) return c.el;
    var d = el("div", "skier");
    var nm = el("div", "name", s.name);
    nm.appendChild(el("small", null, lvl(s) + (s.group ? " · " + s.group : "")));
    if (unsent(st)) nm.appendChild(el("small", "unsent", "not sent"));
    d.appendChild(nm);
    var b = el("div", "btns");
    b.appendChild(mk("p" + (status === "P" ? " on" : ""), "Present", function () { edit(s.key, { status: status === "P" ? "" : "P" }); }));
    b.appendChild(mk("a" + (status === "A" ? " on" : ""), "Absent", function () { edit(s.key, { status: status === "A" ? "" : "A" }); }));
    b.appendChild(mk("note-btn", st && st.note ? "Note ✎" : "Note", function () { noteOpen[s.key] = !noteOpen[s.key]; render(); }));
    d.appendChild(b);
    if (status === "P") { // bus choices only matter for athletes who are there
      var bus = el("div", "bus");
      bus.appendChild(mk(r.busTo ? "" : "off", r.busTo ? "Bus to ✓" : "No bus to", function () { edit(s.key, { busTo: r.busTo ? "N" : "" }); }));
      bus.appendChild(mk(r.busFrom ? "" : "off", r.busFrom ? "Bus back ✓" : "No bus back", function () { edit(s.key, { busFrom: r.busFrom ? "N" : "" }); }));
      d.appendChild(bus);
    }
    if (noteOpen[s.key]) {
      var t = el("input", "note"); t.type = "text"; t.placeholder = "Note for this day";
      t.value = st ? st.note : ""; t.dataset.key = s.key;
      t.onchange = function () { edit(s.key, { note: t.value.trim() }); };
      t.onblur = function () { setTimeout(render, 0); };
      d.appendChild(t);
    } else if (st && st.note) {
      d.appendChild(el("div", "meta", "Note: " + st.note));
    }
    if (st && st.conflict) d.appendChild(el("div", "meta flag", "⚠ Coaches disagree – tap Review differences"));
    nodes[s.key] = { sig: sig, el: d };
    return d;
  }
  function setChildren(box, want) {
    for (var i = 0; i < want.length; i++) if (box.children[i] !== want[i]) box.insertBefore(want[i], box.children[i] || null);
    while (box.children.length > want.length) box.removeChild(box.lastChild);
  }
  function render() {
    setStatus();
    $("who").textContent = email ? "Signed in as " + email : "";
    var c = conflicts();
    $("review").hidden = !c.length;
    $("review").textContent = "Review differences (" + c.length + ")";
    var et = eventText(eventFor(date));
    $("event").textContent = et ? et + "  ✎" : "+ Add event details";
    $("event").classList.toggle("empty", !et);
    $("evwarn").hidden = !evError; $("evwarn").textContent = evError;
    setLevelButtons($("levels"), level, function (l) { level = l; LS.set("level", l); render(); });
    if ($("sum").open) renderSummary();
    var list = $("list");
    if (!roster.length) {
      setChildren(list, [el("div", "msg", online() ? "Sign in (button above) to load the roster." : "No roster on this phone yet. Open the app once with signal and sign in.")]);
      setTally(null); return;
    }
    var rows = dayRows(date, level);
    setTally(tally(rows));
    var focused = document.activeElement && document.activeElement.classList.contains("note");
    if (focused) return; // don't rebuild under someone's typing
    setChildren(list, rows.length ? rows.map(skierNode) : [el("div", "msg", "No " + level + " athletes on the roster.")]);
  }

  // ---------- review differences ----------
  function label(h) {
    var bus = [h.busTo === "N" ? "no bus to" : "", h.busFrom === "N" ? "no bus back" : ""].filter(Boolean).join(", ");
    return (h.status === "P" ? "Present" : h.status === "A" ? "Absent" : "Not marked") +
      (bus ? ", " + bus : "") + (h.note ? " – “" + h.note + "”" : "") + " (" + short(h.coach) + ", " + when(h.at) + ")";
  }
  function nameOf(key) { var r = roster.filter(function (x) { return x.key === key; })[0]; return r ? r.name : key.split(" ")[0]; }
  function openReview() {
    var dlg = $("dlg"), c = conflicts(); dlg.innerHTML = "";
    dlg.appendChild(el("h2", null, c.length ? "Coaches disagree" : "No differences"));
    c.forEach(function (x) {
      var w = el("div", "conf");
      w.appendChild(el("div", "who", nameOf(x.skier)));
      w.appendChild(el("div", null, x.date));
      x.heads.forEach(function (hd) {
        w.appendChild(mk("", "Keep: " + label(hd), function () { record(x.skier, hd, x.heads, x.date); openReview(); }));
      });
      dlg.appendChild(w);
    });
    dlg.appendChild(mk("", c.length ? "Decide later" : "Close", function () { dlg.close(); }));
    if (!dlg.open) dlg.showModal();
  }

  // ---------- event editor ----------
  function openEvent() {
    var dlg = $("dlg"), ev = eventFor(date) || {}, d = date; dlg.innerHTML = "";
    dlg.appendChild(el("h2", null, "Event – " + dayLabel(d)));
    var f = el("div", "form");
    var name = el("input"); name.type = "text"; name.value = ev.name || ""; name.placeholder = "e.g. Time trial";
    var type = el("select");
    TYPES.forEach(function (t) { var o = el("option", null, t); o.value = t; type.appendChild(o); });
    type.value = TYPES.indexOf(ev.type) >= 0 ? ev.type : "Practice";
    var loc = el("input"); loc.type = "text"; loc.value = ev.location || ""; loc.placeholder = "e.g. Trailhead";
    [["Type", type], ["Event name", name], ["Location", loc]].forEach(function (p) {
      var lb = el("label", null, p[0]); lb.appendChild(p[1]); f.appendChild(lb);
    });
    dlg.appendChild(f);
    var row = el("div", "row");
    row.appendChild(mk("save", "Save", function () { saveEvent(d, name.value.trim(), type.value, loc.value.trim()); dlg.close(); }));
    row.appendChild(mk("", "Cancel", function () { dlg.close(); }));
    dlg.appendChild(row);
    if (!dlg.open) dlg.showModal();
  }

  // ---------- summary ----------
  var sumLevel = "All", sumSort = "name", sumQuery = "", sumOpen = {}, sumSig = "";
  function openSummary() { sumLevel = level; sumSig = ""; renderSummary(); if (!$("sum").open) $("sum").showModal(); $("sumBody").scrollTop = 0; }
  function nameLine(r) { return r.s.name + " (" + lvl(r.s) + ")"; }
  function group(box, key, title, rows) {
    var det = el("details", "grp"); det.open = !!sumOpen[key];
    det.ontoggle = function () { sumOpen[key] = det.open; };
    det.appendChild(el("summary", null, title + " (" + rows.length + ")"));
    var ul = el("ul");
    rows.forEach(function (r) { ul.appendChild(el("li", null, nameLine(r))); });
    if (!rows.length) ul.appendChild(el("li", "none", "None"));
    det.appendChild(ul); box.appendChild(det);
  }
  function statusWord(s) { return s === "P" ? "Present" : s === "A" ? "Absent" : "–"; }
  function fillFull(box, rows) {
    box.innerHTML = "";
    var q = sumQuery.toLowerCase();
    var list = rows.filter(function (r) { return !q || r.s.name.toLowerCase().indexOf(q) >= 0; });
    list.sort(function (a, b) {
      if (sumSort === "level" && lvl(a.s) !== lvl(b.s)) return lvl(a.s) === "HS" ? -1 : 1;
      return a.s.name.localeCompare(b.s.name);
    });
    var tb = el("table", "full"), hr = el("tr");
    ["Name", "Level", "Status", "Bus to", "Bus back"].forEach(function (h) { hr.appendChild(el("th", null, h)); });
    tb.appendChild(hr);
    list.forEach(function (r) {
      var tr = el("tr"), absent = r.status === "A";
      [r.s.name, lvl(r.s), statusWord(r.status), absent ? "–" : r.busTo ? "Yes" : "No", absent ? "–" : r.busFrom ? "Yes" : "No"]
        .forEach(function (v) { tr.appendChild(el("td", null, v)); });
      tb.appendChild(tr);
    });
    box.appendChild(tb);
    if (!list.length) box.appendChild(el("div", "none", "No matches."));
  }
  function renderSummary() {
    var sum = $("sum");
    if (sum.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return; // typing in search
    var rows = dayRows(date, sumLevel), t = tally(rows), et = eventText(eventFor(date));
    var sig = JSON.stringify([date, sumLevel, sumSort, et, rows.map(function (r) { return [r.s.key, lvl(r.s), r.status, r.busTo, r.busFrom]; })]);
    if (sig === sumSig) return; // nothing changed: leave the screen (and its scroll) alone
    sumSig = sig;
    var y = $("sumBody") ? $("sumBody").scrollTop : 0;
    sum.innerHTML = "";

    var head = el("div", "sumhead"), top = el("div", "row");
    var h = el("h2", null, "Summary"); h.appendChild(el("small", null, dayLabel(date) + (et ? " – " + et : "")));
    top.appendChild(h);
    top.appendChild(mk("close", "Close", function () { sum.close(); }));
    head.appendChild(top);
    var lv = el("div", "seg");
    setLevelButtons(lv, sumLevel, function (l) { sumLevel = l; renderSummary(); });
    head.appendChild(lv);
    sum.appendChild(head);

    var body = el("div", "sumbody"); body.id = "sumBody";
    var tb = el("table", "counts");
    [["Athletes" + (sumLevel === "All" ? "" : " (" + sumLevel + ")"), t.total],
     ["Present", t.P], ["Absent", t.A], ["Not marked", t.U],
     ["On bus at pickup", t.busTo, t.noTo ? t.P + " present − " + t.noTo + " not riding to" : ""],
     ["On bus at drop-off", t.busFrom, t.noFrom ? t.P + " present − " + t.noFrom + " not riding back" : ""]
    ].forEach(function (x) {
      var tr = el("tr"), th = el("th", null, x[0]);
      if (x[2]) th.appendChild(el("small", null, x[2]));
      tr.appendChild(th); tr.appendChild(el("td", null, String(x[1]))); tb.appendChild(tr);
    });
    body.appendChild(tb);
    body.appendChild(el("div", "small", "Bus counts include only athletes marked Present."));

    group(body, "P", "Attending", rows.filter(function (r) { return r.status === "P"; }));
    group(body, "A", "Not attending", rows.filter(function (r) { return r.status === "A"; }));
    group(body, "U", "Not marked", rows.filter(function (r) { return !r.status; }));
    group(body, "to", "Riding bus to", rows.filter(function (r) { return r.status === "P" && r.busTo; }));
    group(body, "from", "Riding bus back", rows.filter(function (r) { return r.status === "P" && r.busFrom; }));

    var det = el("details", "grp"); det.open = !!sumOpen.full;
    det.ontoggle = function () { sumOpen.full = det.open; };
    det.appendChild(el("summary", null, "Full list (" + rows.length + ")"));
    var tools = el("div", "row tools");
    var search = el("input", "search"); search.type = "search"; search.placeholder = "Search name"; search.value = sumQuery;
    var box = el("div");
    search.oninput = function () { sumQuery = search.value; fillFull(box, rows); };
    tools.appendChild(search);
    tools.appendChild(el("span", "small", "Sort:"));
    [["name", "Name"], ["level", "HS/MS"]].forEach(function (x) {
      tools.appendChild(mk(sumSort === x[0] ? "on" : "", x[1], function () { sumSort = x[0]; renderSummary(); }));
    });
    det.appendChild(tools); det.appendChild(box); fillFull(box, rows);
    body.appendChild(det);
    sum.appendChild(body);
    body.scrollTop = y;
  }

  // Date button: small weekday (or "Today") over a big "Dec 15", so it fits narrow phones.
  function setDate() {
    var p = date.split("-").map(Number), x = new Date(p[0], p[1] - 1, p[2]), isToday = date === today();
    var lab = $("dateLabel"); lab.innerHTML = "";
    lab.appendChild(el("small", null, isToday ? "Today" : x.toLocaleDateString([], { weekday: "short" })));
    lab.appendChild(el("b", null, x.toLocaleDateString([], { month: "short", day: "numeric" })));
    lab.parentNode.classList.toggle("today", isToday);
    $("date").value = date; noteOpen = {}; render();
  }

  // ---------- wiring ----------
  $("date").onchange = function () { if (this.value) { date = this.value; setDate(); } };
  // Phones open the date picker on tap; desktop browsers need asking.
  $("date").onclick = function () { try { if (this.showPicker && !matchMedia("(pointer: coarse)").matches) this.showPicker(); } catch (e) {} };
  $("prev").onclick = function () { shift(-1); };
  $("next").onclick = function () { shift(1); };
  $("review").onclick = openReview;
  $("event").onclick = openEvent;
  $("sumBtn").onclick = openSummary;
  $("refresh").onclick = function () { netOk = true; evError = ""; haveToken() ? sync() : signIn(); };
  $("signout").onclick = function () {
    if (token && window.google && google.accounts) google.accounts.oauth2.revoke(token, function () {});
    token = null; email = ""; LS.set("email", ""); needSignIn = true; render();
  };
  document.addEventListener("click", autoReconnect, true); // capture: runs inside the tap, before the button's own handler
  window.addEventListener("online", function () { netOk = true; loadGis().then(initClient).catch(function () {}); render(); sync(); });
  window.addEventListener("offline", function () { render(); });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) sync(); });
  setInterval(function () { if (!document.hidden) sync(); }, C.POLL_MS || 15000);

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(function () {});
  setDate();
  if (online()) loadGis().then(initClient).catch(function () {});
})();
