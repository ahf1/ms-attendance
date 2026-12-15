/* MS Nordic Attendance: offline-first attendance that syncs to a Google Sheet.
 *
 * Data model: the "Attendance Log" tab is append-only. Each row is one tap:
 *   A Entry ID | B Entered At | C Practice Date | D Skier | E Status | F Note | G Coach | H Based On
 * "Based On" lists the entry IDs this coach was looking at when they tapped.
 * For a skier on a date, the "heads" are entries no later entry is based on.
 * One head (or several that agree) = settled. Heads that disagree = two coaches
 * changed it without seeing each other's change (e.g. both offline): shown
 * under "Review differences" until someone picks one.
 */
(function () {
  "use strict";
  var C = window.APP_CONFIG;
  var SCOPE = "https://www.googleapis.com/auth/spreadsheets openid email";
  var API = "https://sheets.googleapis.com/v4/spreadsheets/";

  // ---------- storage ----------
  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem("att:" + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem("att:" + k, JSON.stringify(v)); } catch (e) {} }
  };
  var roster = LS.get("roster", []);     // [{key, name, group}]
  var entries = LS.get("entries", []);   // rows from the sheet
  var queue = LS.get("queue", []);       // entries not yet in the sheet
  var email = LS.get("email", "");
  var lastSync = LS.get("lastSync", 0);
  var token = null, tokenExp = 0, tokenClient = null, gisLoading = null;
  var date = today(), noteOpen = {}, busy = false, needSignIn = !email, netOk = navigator.onLine;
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

  // ---------- conflict logic ----------
  function allEntries() {
    var seen = {}, out = [];
    entries.concat(queue).forEach(function (e) { if (!seen[e.id]) { seen[e.id] = 1; out.push(e); } });
    return out;
  }
  function stateFor(d, skier, all) {
    var list = (all || allEntries()).filter(function (e) { return e.date === d && e.skier === skier; });
    if (!list.length) return null;
    var based = {};
    list.forEach(function (e) { (e.basedOn || "").split(",").forEach(function (b) { if (b) based[b] = 1; }); });
    var heads = list.filter(function (e) { return !based[e.id]; });
    if (!heads.length) heads = list.slice(-1);
    heads.sort(function (a, b) { return a.at < b.at ? -1 : 1; });
    var top = heads[heads.length - 1];
    var conflict = heads.some(function (h) { return h.status !== top.status || (h.note || "") !== (top.note || ""); });
    return { status: top.status, note: top.note || "", heads: heads, conflict: conflict, pending: queue.some(function (q) { return q.date === d && q.skier === skier; }) };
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
  function record(skier, status, note, basedOnHeads, d) {
    var e = { id: uid(), at: new Date().toISOString(), date: d || date, skier: skier, status: status, note: note || "", coach: email || "unknown", basedOn: basedOnHeads.map(function (h) { return h.id; }).join(",") };
    queue.push(e); LS.set("queue", queue);
    render(); sync();
  }
  function edit(skier, patch) {
    var s = stateFor(date, skier);
    var status = "status" in patch ? patch.status : (s ? s.status : "");
    var note = "note" in patch ? patch.note : (s ? s.note : "");
    if (s && status === s.status && note === s.note && !s.conflict) return;
    record(skier, status, note, s ? s.heads : []);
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
  function signIn() {
    if (!online()) { render(); return; }
    loadGis().then(function () {
      if (!tokenClient) {
        tokenClient = google.accounts.oauth2.initTokenClient({
          client_id: C.CLIENT_ID, scope: SCOPE,
          callback: function (r) {
            if (r && r.access_token) {
              token = r.access_token; tokenExp = Date.now() + (r.expires_in - 120) * 1000; needSignIn = false;
              whoAmI().then(sync);
            } else { needSignIn = true; render(); }
          },
          error_callback: function () { needSignIn = true; render(); }
        });
      }
      tokenClient.requestAccessToken({ prompt: email ? "" : "select_account", login_hint: email || undefined });
    }).catch(function () { netOk = false; render(); });
  }
  function haveToken() { return token && Date.now() < tokenExp; }
  function whoAmI() {
    return fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: "Bearer " + token } })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (j) {
        if (j.email) {
          email = j.email; LS.set("email", email);
          queue.forEach(function (q) { if (q.coach === "unknown") q.coach = email; }); LS.set("queue", queue);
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

  function pull() {
    return Promise.all([
      api(rng(C.ROSTER_SPREADSHEET_ID, C.ROSTER_RANGE)),
      api(rng(C.LOG_SPREADSHEET_ID, "'" + C.LOG_SHEET + "'!A2:H"))
    ]).then(function (res) {
      var r = (res[0].values || []).filter(function (x) { return x[0]; }).map(function (x) {
        var first = String(x[0]).trim(), ini = String(x[1] || "").trim().charAt(0).toUpperCase();
        var name = first + (ini ? " " + ini + "." : "");
        return { key: name, name: name, group: x[2] || "" };
      });
      r.sort(function (a, b) { return a.name.localeCompare(b.name); });
      if (r.length) { roster = r; LS.set("roster", roster); }
      entries = (res[1].values || []).filter(function (x) { return x[0]; }).map(function (x) {
        return { id: x[0], at: x[1] || "", date: x[2] || "", skier: x[3] || "", status: x[4] || "", note: x[5] || "", coach: x[6] || "", basedOn: x[7] || "" };
      });
      LS.set("entries", entries);
      var have = {}; entries.forEach(function (e) { have[e.id] = 1; });
      queue = queue.filter(function (q) { return !have[q.id]; }); LS.set("queue", queue);
    });
  }
  function push() {
    if (!queue.length) return Promise.resolve();
    var batch = queue.slice();
    var rows = batch.map(function (e) { return [e.id, e.at, e.date, e.skier, e.status, e.note, e.coach, e.basedOn]; });
    return api(rng(C.LOG_SPREADSHEET_ID, "'" + C.LOG_SHEET + "'!A:H") + ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS",
      { method: "POST", body: JSON.stringify({ values: rows }) })
      .then(function () {
        var ids = {}; batch.forEach(function (b) { ids[b.id] = 1; });
        entries = entries.concat(batch); LS.set("entries", entries);
        queue = queue.filter(function (q) { return !ids[q.id]; }); LS.set("queue", queue);
      });
  }
  function sync() {
    if (busy) return;
    if (!navigator.onLine) { render(); return; }
    if (!haveToken()) { needSignIn = true; render(); return; }
    busy = true; render();
    push().then(pull).then(function () {
      lastSync = Date.now(); LS.set("lastSync", lastSync); netOk = true;
    }).catch(function (e) { console.warn(e); })
      .then(function () { busy = false; render(); var c = conflicts(); if (c.length && !$("dlg").open && !reviewShownFor[c.length]) { reviewShownFor[c.length] = 1; openReview(); } });
  }
  var reviewShownFor = {};

  // ---------- rendering ----------
  function setStatus() {
    var el = $("status"), n = queue.length;
    el.className = ""; el.onclick = null;
    if (!online()) {
      el.className = "offline";
      el.textContent = "OFFLINE – saved on this phone" + (n ? " (" + n + " to send)" : "");
    } else if (needSignIn || !haveToken()) {
      el.className = "signin"; el.onclick = signIn;
      el.textContent = (email ? "Tap to reconnect" : "Tap to sign in with Google") + (n ? " – " + n + " to send" : "");
    } else {
      el.textContent = busy ? "Syncing…" : "Online – synced " + (lastSync ? new Date(lastSync).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "") + (n ? " (" + n + " to send)" : "");
    }
  }
  function mk(cls, txt, fn) { var b = document.createElement("button"); b.className = cls; b.textContent = txt; b.onclick = fn; return b; }
  function render() {
    setStatus();
    $("who").textContent = email ? "Signed in as " + email : "";
    var c = conflicts();
    $("review").hidden = !c.length;
    $("review").textContent = "Review differences (" + c.length + ")";
    var list = $("list");
    if (!roster.length) {
      list.innerHTML = "";
      var m = document.createElement("div"); m.className = "msg";
      m.textContent = online() ? "Sign in (button above) to load the roster." : "No roster on this phone yet. Open the app once with signal and sign in.";
      list.appendChild(m); $("count").textContent = ""; return;
    }
    var focused = document.activeElement && document.activeElement.classList.contains("note") ? document.activeElement.dataset.key : null;
    if (focused) return; // don't rebuild under someone's typing
    var all = allEntries(), p = 0, a = 0, frag = document.createDocumentFragment();
    roster.forEach(function (s) {
      var st = stateFor(date, s.key, all), status = st ? st.status : "";
      if (status === "P") p++; if (status === "A") a++;
      var d = document.createElement("div"); d.className = "skier";
      var nm = document.createElement("div"); nm.className = "name"; nm.textContent = s.name;
      if (s.group) { var g = document.createElement("small"); g.textContent = s.group; nm.appendChild(g); }
      d.appendChild(nm);
      var b = document.createElement("div"); b.className = "btns";
      b.appendChild(mk("p" + (status === "P" ? " on" : ""), "Present", function () { edit(s.key, { status: status === "P" ? "" : "P" }); }));
      b.appendChild(mk("a" + (status === "A" ? " on" : ""), "Absent", function () { edit(s.key, { status: status === "A" ? "" : "A" }); }));
      b.appendChild(mk("note-btn", st && st.note ? "Note ✎" : "Note", function () { noteOpen[s.key] = !noteOpen[s.key]; render(); }));
      d.appendChild(b);
      if (noteOpen[s.key]) {
        var t = document.createElement("input"); t.className = "note"; t.type = "text"; t.placeholder = "Note for this day";
        t.value = st ? st.note : ""; t.dataset.key = s.key;
        t.onchange = function () { edit(s.key, { note: t.value.trim() }); };
        t.onblur = function () { setTimeout(render, 0); };
        d.appendChild(t);
      } else if (st && st.note) {
        var n = document.createElement("div"); n.className = "meta"; n.textContent = "Note: " + st.note; d.appendChild(n);
      }
      if (st && st.conflict) { var f = document.createElement("div"); f.className = "meta flag"; f.textContent = "⚠ Coaches disagree – tap Review differences"; d.appendChild(f); }
      else if (st && st.pending) { var q = document.createElement("div"); q.className = "meta flag"; q.textContent = "Not sent yet"; d.appendChild(q); }
      frag.appendChild(d);
    });
    var y = window.scrollY; list.innerHTML = ""; list.appendChild(frag); window.scrollTo(0, y);
    $("count").textContent = "Present " + p + " · Absent " + a + " · Not marked " + (roster.length - p - a);
  }
  function label(h) {
    return (h.status === "P" ? "Present" : h.status === "A" ? "Absent" : "Not marked") + (h.note ? " – “" + h.note + "”" : "") + " (" + short(h.coach) + ", " + when(h.at) + ")";
  }
  function nameOf(key) { var r = roster.filter(function (x) { return x.key === key; })[0]; return r ? r.name : key.split(" ")[0]; }
  function openReview() {
    var dlg = $("dlg"), c = conflicts(); dlg.innerHTML = "";
    var h = document.createElement("h2"); h.textContent = c.length ? "Coaches disagree" : "No differences"; dlg.appendChild(h);
    c.forEach(function (x) {
      var w = document.createElement("div"); w.className = "conf";
      var t = document.createElement("div"); t.className = "who"; t.textContent = nameOf(x.skier);
      var dd = document.createElement("div"); dd.textContent = x.date;
      w.appendChild(t); w.appendChild(dd);
      x.heads.forEach(function (hd) {
        w.appendChild(mk("", "Keep: " + label(hd), function () { record(x.skier, hd.status, hd.note, x.heads, x.date); openReview(); }));
      });
      dlg.appendChild(w);
    });
    dlg.appendChild(mk("", c.length ? "Decide later" : "Close", function () { dlg.close(); }));
    if (!dlg.open) dlg.showModal();
  }
  function setDate() { $("date").value = date; noteOpen = {}; render(); }

  // ---------- wiring ----------
  $("date").onchange = function () { if (this.value) { date = this.value; setDate(); } };
  $("prev").onclick = function () { shift(-1); };
  $("next").onclick = function () { shift(1); };
  $("review").onclick = openReview;
  $("refresh").onclick = function () { netOk = true; haveToken() ? sync() : signIn(); };
  $("signout").onclick = function () {
    if (token && window.google && google.accounts) google.accounts.oauth2.revoke(token, function () {});
    token = null; email = ""; LS.set("email", ""); needSignIn = true; render();
  };
  var compact = false;
  window.addEventListener("scroll", function () { var c = window.scrollY > 30; if (c !== compact) { compact = c; document.body.classList.toggle("compact", c); } }, { passive: true });
  window.addEventListener("online", function () { netOk = true; render(); sync(); });
  window.addEventListener("offline", function () { render(); });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) sync(); });
  setInterval(function () { if (!document.hidden) sync(); }, C.POLL_MS || 15000);

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(function () {});
  setDate();
  if (online()) loadGis().catch(function () {});
})();
