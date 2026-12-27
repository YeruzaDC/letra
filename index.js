(function(u,a,R,i,n,y,p){"use strict";
const React=a.React,ReactNative=a.ReactNative,FluxDispatcher=a.FluxDispatcher;
const findByProps=R.findByProps,findByName=R.findByName;
const patcher=n.patcher,logger=n.logger,storage=i.storage,vendetta=n;
const Forms=y.Forms,useProxy=p.useProxy;
/*
 * Statusify Movil: port no oficial para Kettu/Revenge de Statusify
 * (https://github.com/KurepaBoss/Statusify).
 *
 * MIT License - Copyright (c) 2026 KurepaBoss
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction,
 * including without limitation the rights to use, copy, modify, merge, publish, distribute,
 * sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions: The above copyright notice and this
 * permission notice shall be included in all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
 * BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 * DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

// Hermes: solo promesas con .then, sin async/await ni clases.
var DEFAULTS = {
  enabled: true, appId: "", appName: "Música", offsetMs: 0,
  detailsTpl: "{title} — {artist}", stateTpl: "{lyric}",
  instrumental: "🎵 ─ ─ ─ ─ ─ ─ 🎵",
  spotifyLayout: true, showPaused: false, showSong: true, linkTrack: true, listenButton: false,
  manualText: ""
};
Object.keys(DEFAULTS).forEach(function (k) { if (storage[k] === undefined) storage[k] = DEFAULTS[k]; });

var SOCKET_ID = "StatusifyMovil";
var POLL_MS = 5000, TICK_MS = 250, RATE_CALLS = 5, RATE_WINDOW = 20000, MIN_GAP = 4000, MAX_TEXT = 128;
var ROWS = 3, CARD_LINE = 34, MAX_DELAY = 800, HORIZON = 30000;

var running = false, epoch = 0, tickTimer = null;
var track = null;      // {key, title, artist, album, art, duration, id}
var clock = null;      // {start, pos, playing}
var lyrics = null;     // {synced: [{t, w}]} o {synced: []}
var group = null;      // {key, from, to, text}
var manual = null;     // {start}
var sends = [], lastSig = "", shown = false;
var nextPoll = 0, polling = false, token = null, connId = null, tokenWait = 0;
var lyricCache = {}, artCache = {};
var info = { source: "—", song: "—", lyric: "—", error: "" };

function fail(where, e) {
  var msg = e && (e.message || e.status) ? (e.message || "HTTP " + e.status) : String(e);
  info.error = where + ": " + msg;
  logger.warn("[Statusify] " + info.error);
}

// ---------- utilidades portadas de lyrics.rs ----------
function cut(s, n) { return Array.from(String(s)).slice(0, n).join(""); }

function cleanTitle(t) {
  return String(t)
    .replace(/\s*[(\[](feat\.?|ft\.?|with)\s[^)\]]*[)\]]/gi, "")
    .replace(/\s+-\s+.*(remaster|version|edit|mix|live|mono|stereo).*$/i, "")
    .trim();
}

function bareTitle(t) {
  var c = cleanTitle(t);
  var version = /\b(remix|mix|edit|live|version|ver|acoustic|instrumental|karaoke|demo|cover|sped|slowed|nightcore|reprise|mashup|part|pt)\b/i;
  var bare = c.replace(/\s*[(\[（][^(\[（)\]）]*[)\]）]/g, function (m) { return version.test(m) ? m : ""; }).trim();
  return bare || c;
}

function firstArtist(a) {
  return String(a).split(/[,;&•、،(（]/).map(function (p) { return p.trim(); }).filter(Boolean)[0] || "";
}

function words(s) {
  return String(s).toLowerCase().split(/[\s,;&•、()\[\]\-.'’"!?/]+/).filter(Boolean);
}

function sameArtists(found, ours) {
  var f = words(found), o = words(ours), joins = ["and", "feat", "ft", "featuring", "with"];
  return f.length > 0 && f.every(function (w) { return o.indexOf(w) >= 0 || joins.indexOf(w) >= 0; });
}

function parseLrc(text) {
  var out = [];
  String(text || "").split("\n").forEach(function (raw) {
    var rest = raw.trim(), times = [], m;
    var tag = /^\[(\d+):(\d+)(?:[.:](\d+))?\]/;
    while ((m = rest.match(tag))) {
      var frac = ((m[3] || "0") + "00").slice(0, 3);
      times.push((Number(m[1]) * 60 + Number(m[2])) * 1000 + Number(frac));
      rest = rest.slice(m[0].length);
    }
    times.forEach(function (t) { out.push({ t: t, w: rest.trim() }); });
  });
  return out.sort(function (a, b) { return a.t - b.t; });
}

// Sincronizada gana a simple; la duracion mas cercana desempata (tolerancia 3 s).
function pickLrclib(results, durationMs) {
  var best = null, bestRank = 0;
  (Array.isArray(results) ? results : []).forEach(function (r) {
    if (!r || r.instrumental) return;
    var diff = durationMs > 0 ? Math.abs((Number(r.duration) || 0) - durationMs / 1000) : 0;
    if (durationMs > 0 && diff > 3) return;
    var synced = parseLrc(r.syncedLyrics);
    if (!synced.length && !String(r.plainLyrics || "").trim()) return;
    var rank = (synced.length ? 0 : 1000) + Math.min(diff, 999);
    if (!best || rank < bestRank) { best = { synced: synced }; bestRank = rank; }
  });
  return best;
}

function searchLrclib(artist, title) {
  return askLrclib("track_name=" + encodeURIComponent(title) + "&artist_name=" + encodeURIComponent(artist));
}

function searchFree(text) { return askLrclib("q=" + encodeURIComponent(text)); }

function askLrclib(q) {
  return fetch("https://lrclib.net/api/search?" + q, {
    headers: { "Lrclib-Client": "Statusify-Movil (https://github.com/KurepaBoss/Statusify)" }
  }).then(function (r) {
    if (!r.ok) throw new Error("LRCLIB HTTP " + r.status);
    return r.json();
  });
}

function findLyrics(t) {
  var named = cleanTitle(t.title), lead = firstArtist(t.artist), bare = bareTitle(t.title);
  function mine(res) {
    var same = (Array.isArray(res) ? res : []).filter(function (r) { return sameArtists(r.artistName, t.artist); });
    return pickLrclib(same, t.duration);
  }
  function good(x) { return x && x.synced.length; }
  return searchLrclib(t.artist, named).then(function (res) {
    var first = pickLrclib(res, t.duration);
    if (good(first) || !lead) return first;
    return searchLrclib(lead, bare).then(function (res2) {
      var second = mine(res2);
      if (good(second)) return second;
      return searchFree(bare + " " + lead).then(function (res3) {
        var third = mine(res3);
        return good(third) ? third : first || second || third;
      });
    });
  });
}

function loadLyrics() {
  var t = track, key = t.key, mine = epoch;
  if (lyricCache[key]) { lyrics = lyricCache[key]; return; }
  lyrics = null;
  info.lyric = "buscando…";
  findLyrics(t).then(function (found) {
    if (mine !== epoch) return;
    lyricCache[key] = found || { synced: [] };
    if (track && track.key === key) {
      lyrics = lyricCache[key];
      info.lyric = lyrics.synced.length ? "sincronizada (" + lyrics.synced.length + " líneas)" : "no hay letra sincronizada";
    }
  }).catch(function (e) {
    if (mine !== epoch) return;
    fail("Letra", e);
    setTimeout(function () { if (mine === epoch && track && track.key === key && !lyrics) loadLyrics(); }, 15000);
  });
}

// ---------- que esta sonando ----------
function api() {
  return findByProps("getAPIBaseURL", "get") || findByProps("get", "post", "put", "patch");
}

// Token de TU Spotify conectado a Discord. No se guarda ni se muestra.
function getToken() {
  if (token) return Promise.resolve(token);
  if (Date.now() < tokenWait) return Promise.resolve(null);
  var http = api();
  if (!http) return Promise.reject(new Error("no se encontró el módulo HTTP de Discord"));
  tokenWait = Date.now() + 30000;
  return http.get({ url: "/users/@me/connections" }).then(function (res) {
    var sp = (res.body || []).filter(function (c) { return c.type === "spotify"; })[0];
    if (!sp) throw new Error("conecta Spotify en Ajustes > Conexiones");
    connId = sp.id;
    return http.get({ url: "/users/@me/connections/spotify/" + connId + "/access-token" });
  }).then(function (res) {
    token = res.body && res.body.access_token;
    if (token) tokenWait = 0;
    return token;
  });
}

function fromApi() {
  return getToken().then(function (tk) {
    if (!tk) return undefined;
    return fetch("https://api.spotify.com/v1/me/player/currently-playing", {
      headers: { Authorization: "Bearer " + tk }
    }).then(function (r) {
      if (r.status === 204) return null;
      if (r.status === 401) { token = null; return undefined; }
      if (r.status === 429) {
        nextPoll = Date.now() + (Number(r.headers && r.headers.get("retry-after")) || 30) * 1000;
        return undefined;
      }
      if (!r.ok) throw new Error("Spotify HTTP " + r.status);
      return r.json().then(function (j) {
        var it = j && j.item;
        if (!it || !it.artists) return null; // anuncio o podcast
        var img = it.album && it.album.images && it.album.images[0];
        return {
          title: it.name,
          artist: it.artists.map(function (a) { return a.name; }).join(", "),
          album: (it.album && it.album.name) || "",
          art: img ? img.url : "",
          duration: it.duration_ms, id: it.id,
          pos: j.progress_ms || 0, playing: !!j.is_playing, source: "Spotify (conexión)"
        };
      });
    });
  });
}

// Plan B: la actividad "Spotify" que Discord ya muestra en tu perfil.
function fromPresence() {
  var users = findByProps("getCurrentUser");
  var me = users && users.getCurrentUser && users.getCurrentUser();
  if (!me) return null;
  var list = [];
  var presence = findByProps("getActivities", "getStatus");
  if (presence) list = list.concat(presence.getActivities(me.id) || []);
  var sessions = findByProps("getSessions");
  if (sessions && sessions.getSessions) {
    var all = sessions.getSessions() || {};
    Object.keys(all).forEach(function (k) { list = list.concat(all[k].activities || []); });
  }
  var a = list.filter(function (x) { return x && x.name === "Spotify" && x.type === 2 && x.timestamps; })[0];
  if (!a) return null;
  var start = Number(a.timestamps.start), end = Number(a.timestamps.end);
  if (!start || Date.now() > end + 2000) return null;
  var img = String((a.assets && a.assets.large_image) || "");
  return {
    title: a.details || "", artist: String(a.state || "").replace(/;/g, ","),
    album: (a.assets && a.assets.large_text) || "",
    art: img.indexOf("spotify:") === 0 ? "https://i.scdn.co/image/" + img.slice(8) : "",
    duration: end - start, id: a.sync_id || "",
    pos: Date.now() - start, playing: true, source: "Actividad de Discord"
  };
}

function setSong(s) {
  if (!s || !s.title) {
    track = null; clock = null; lyrics = null; group = null;
    info.song = "nada sonando"; info.lyric = "—";
    return;
  }
  var key = s.id || s.artist + "|" + s.title;
  info.source = s.source;
  info.song = s.title + " — " + s.artist;
  if (!track || track.key !== key) {
    track = { key: key, title: s.title, artist: s.artist, album: s.album, art: s.art, duration: s.duration, id: s.id, since: Date.now() };
    clock = null; group = null;
    loadLyrics();
  }
  var start = Date.now() - s.pos;
  // Solo re-sincroniza si hubo un salto (mas de 1.5 s), como Statusify.
  if (!clock || clock.playing !== s.playing || !s.playing || Math.abs(clock.start - start) > 1500) {
    clock = { start: start, pos: s.pos, playing: s.playing };
  }
}

function poll() {
  if (polling || Date.now() < nextPoll) return;
  if (manual) return;
  polling = true;
  nextPoll = Date.now() + POLL_MS;
  var mine = epoch;
  fromApi().then(function (s) {
    if (s === undefined) return fromPresence();
    info.error = "";
    return s;
  }, function (e) {
    fail("Spotify", e);
    return fromPresence();
  }).then(function (s) {
    if (mine !== epoch) return;
    polling = false;
    if (!manual) setSong(s);
  }).catch(function (e) {
    if (mine !== epoch) return;
    polling = false;
    fail("Canción", e);
  });
}

// ---------- el estado de Discord ----------
function dispatch(activity) {
  FluxDispatcher.dispatch({ type: "LOCAL_ACTIVITY_UPDATE", activity: activity, pid: 1608, socketId: SOCKET_ID });
}

function clear() {
  if (!shown) return;
  dispatch(null);
  shown = false; lastSig = "";
}

function assetFor(url) {
  if (!url || !storage.appId) return null;
  var key = storage.appId + "|" + url;
  if (artCache[key] !== undefined) return artCache[key];
  var mod = findByProps("fetchAssetIds") || findByProps("getAssetIds");
  var fn = mod && (mod.fetchAssetIds || mod.getAssetIds);
  var fallback = url.indexOf("https://i.scdn.co/image/") === 0 ? "spotify:" + url.slice(24) : null;
  if (!fn) { artCache[key] = fallback; return fallback; }
  artCache[key] = null; // en camino
  Promise.resolve().then(function () { return fn.call(mod, storage.appId, [url]); }).then(function (ids) {
    artCache[key] = (ids && ids[0]) || fallback;
  }).catch(function () { artCache[key] = fallback; });
  return null;
}

function render(tpl, lyric) {
  var v = { title: track.title, artist: track.artist, album: track.album, lyric: lyric };
  return String(tpl).replace(/\{(title|artist|album|lyric)\}/g, function (m, k) { return v[k]; }).trim();
}

function groupEnd(L, i, size) {
  var to = i;
  while (to + 1 < L.length && to - i + 1 < size && L[to + 1].w && L[to + 1].t - L[to].t < MIN_GAP) to++;
  return to;
}

// Simula los proximos 30 s: ¿caben en el limite mostrando "size" lineas por vez?
function fits(L, i, pos, size) {
  var now = Date.now();
  var win = sends.map(function (t) { return pos - (now - t); });
  var idx = i;
  while (idx < L.length && L[idx].t < pos + HORIZON) {
    var due = idx === i ? pos : L[idx].t, end = idx;
    if (L[idx].w) end = groupEnd(L, idx, size);
    else if (idx + 1 < L.length && L[idx + 1].t - L[idx].t < MIN_GAP) { idx++; continue; }
    var at = win.length >= RATE_CALLS ? Math.max(due, win[win.length - RATE_CALLS] + RATE_WINDOW) : due;
    if (at - due > MAX_DELAY) return false;
    win.push(at);
    idx = end + 1;
  }
  return true;
}

// Las lineas de la letra que tocan ahora (normalmente una sola).
function lyricAt(pos) {
  var L = lyrics && lyrics.synced;
  if (!L || !L.length) return [];
  var i = -1;
  while (i + 1 < L.length && L[i + 1].t <= pos) i++;
  if (i < 0) return L[0].t > 8000 ? [storage.instrumental] : [];
  if (group && group.key === track.key && i >= group.from && i <= group.to) return group.lines;
  if (!L[i].w) {
    var next = i + 1 < L.length ? L[i + 1].t : L[i].t + 10000;
    if (next - L[i].t < MIN_GAP && group) return group.lines;
    return [storage.instrumental];
  }
  var size = 1;
  while (size < ROWS && !fits(L, i, pos, size)) size++;
  var to = groupEnd(L, i, size);
  group = { key: track.key, from: i, to: to, lines: L.slice(i, to + 1).map(function (x) { return x.w; }) };
  return group.lines;
}

// Una linea larga se parte en dos mitades parejas, como se ve en Spotify.
function splitLine(text) {
  if (Array.from(text).length <= CARD_LINE) return [text];
  var list = text.split(" "), best = null, bestLen = Infinity;
  for (var k = 1; k < list.length; k++) {
    var a = list.slice(0, k).join(" "), b = list.slice(k).join(" ");
    var len = Math.max(a.length, b.length);
    if (a.length >= 2 && b.length >= 2 && len < bestLen) { best = [a, b]; bestLen = len; }
  }
  return best || [text];
}

function field(text) {
  var t = cut(text, MAX_TEXT);
  return t.length < 2 ? t + " ♪" : t;
}

function buildActivity(lines, playing) {
  var label = cut(track.title + " — " + track.artist, MAX_TEXT);
  var album = track.album.length >= 2 ? track.album : label;
  var picture = assetFor(track.art);
  var details, state, third = album;
  if (storage.spotifyLayout) {
    var parts = lines.length === 1 ? splitLine(lines[0]) : lines;
    if (!playing) { details = field(track.title); state = "⏸ En pausa"; }
    else if (!parts.length) { details = field(track.title); state = field(track.artist); }
    else {
      details = field(parts[0]);
      state = field(parts.length > 1 ? parts[1] : label);
      if (parts.length === 2) third = label;
      if (parts.length > 2) {
        if (picture) third = parts.slice(2).join(" ");
        else state = field(parts.slice(1).join(" / "));
      }
    }
  } else {
    var lyric = lines.join(", ");
    details = cut(render(storage.detailsTpl, lyric), MAX_TEXT);
    if (details.length < 2) details = label;
    state = cut(render(storage.stateTpl, lyric), MAX_TEXT);
    if ((!lyric && storage.stateTpl === "{lyric}") || state.length < 2) state = "— ";
    if (!playing) state = "⏸ En pausa";
  }
  var act = {
    name: storage.appName || "Música", type: 2, flags: 1,
    details: details, state: state,
    status_display_type: storage.showSong ? 2 : 0
  };
  if (storage.appId) act.application_id = storage.appId;
  if (picture) act.assets = { large_image: picture, large_text: field(third) };
  var url = track.id ? "https://open.spotify.com/track/" + track.id : "";
  if (url && storage.linkTrack) act.details_url = url;
  if (url && storage.listenButton && storage.appId) {
    act.buttons = ["Listen on Spotify"];
    act.metadata = { button_urls: [url] };
  }
  if (playing && track.duration > 0) {
    var start = Math.round(clock.start);
    act.timestamps = { start: start, end: start + track.duration };
  }
  return act;
}

function publish(act) {
  var sig = JSON.stringify(act);
  if (sig === lastSig) return;
  var now = Date.now();
  sends = sends.filter(function (t) { return now - t < RATE_WINDOW; });
  if (sends.length >= RATE_CALLS) return; // se reintenta en el siguiente tick
  sends.push(now);
  dispatch(act);
  lastSig = sig; shown = true;
}

function update() {
  if (!storage.enabled || !track || !clock) { clear(); return; }
  var pos = (clock.playing ? Date.now() - clock.start : clock.pos) - Number(storage.offsetMs || 0);
  if (!manual && clock.playing && track.duration > 0 && pos > track.duration + 1000) nextPoll = 0;
  if (manual) {
    var L = lyrics && lyrics.synced;
    if (L && L.length && pos > L[L.length - 1].t + 15000) { stopManual(); return; }
  }
  if (!clock.playing && !storage.showPaused) { clear(); return; }
  // Espera un momento la portada para no gastar dos actualizaciones al cambiar de cancion.
  if (track.art && storage.appId && assetFor(track.art) === null && Date.now() - track.since < 1500) return;
  publish(buildActivity(lyricAt(pos), clock.playing));
}

function tick() {
  if (!running) return;
  try {
    if (storage.enabled) poll();
    update();
  } catch (e) { fail("Estado", e); }
}

// ---------- modo manual ----------
function startManual() {
  var parts = String(storage.manualText || "").split(" - ");
  if (parts.length < 2) { info.error = "Modo manual: escribe Artista - Canción"; return; }
  var artist = parts.shift().trim(), title = parts.join(" - ").trim();
  if (!artist || !title) { info.error = "Modo manual: escribe Artista - Canción"; return; }
  manual = { start: Date.now() };
  track = { key: "manual|" + artist + "|" + title, title: title, artist: artist, album: "", art: "", duration: 0, id: "" };
  clock = { start: manual.start, pos: 0, playing: true };
  group = null; info.error = ""; info.source = "Manual"; info.song = title + " — " + artist;
  loadLyrics();
}

function stopManual() {
  manual = null; track = null; clock = null; lyrics = null; group = null; nextPoll = 0;
  info.song = "—"; info.lyric = "—";
  clear();
}

// ---------- ajustes ----------
function Settings() {
  useProxy(storage);
  var h = React.createElement;
  var state = React.useState(0), redraw = state[1];
  React.useEffect(function () {
    var id = setInterval(function () { redraw(function (n) { return n + 1; }); }, 1000);
    return function () { clearInterval(id); };
  }, []);
  var FormSection = Forms.FormSection, FormRow = Forms.FormRow, FormSwitchRow = Forms.FormSwitchRow;
  var FormInput = Forms.FormInput, FormText = Forms.FormText;
  var sw = function (label, key) {
    return h(FormSwitchRow, { label: label, value: !!storage[key], onValueChange: function (v) { storage[key] = v; tick(); } });
  };
  var input = function (title, key, placeholder, extra) {
    return h(FormInput, Object.assign({
      title: title, placeholder: placeholder, value: String(storage[key]),
      onChange: function (v) { storage[key] = v; }
    }, extra || {}));
  };
  var row = function (label, sub, onPress) { return h(FormRow, { label: label, subLabel: sub, onPress: onPress }); };
  return h(ReactNative.ScrollView, { style: { paddingBottom: 40 } },
    h(FormSection, { title: "Qué está pasando" },
      row("Canción", info.song),
      row("Letra", info.lyric),
      row("Fuente", info.source),
      info.error ? row("Último error", info.error) : null),
    h(FormSection, { title: "Principal" },
      sw("Activado", "enabled"),
      input("Application ID (Developer Portal)", "appId", "123456789012345678",
        { keyboardType: "numeric", onChange: function (v) { storage.appId = String(v).replace(/\D/g, ""); artCache = {}; } }),
      input("Nombre que aparece en «Escuchando…»", "appName", "Música")),
    h(FormSection, { title: "Letra" },
      sw("Diseño tipo Spotify (una línea por renglón)", "spotifyLayout"),
      row("Retrasar 0,25 s (la letra va adelantada)", "Ajuste actual: " + storage.offsetMs + " ms",
        function () { storage.offsetMs = Math.min(5000, Number(storage.offsetMs) + 250); group = null; }),
      row("Adelantar 0,25 s (la letra va atrasada)", "Ajuste actual: " + storage.offsetMs + " ms",
        function () { storage.offsetMs = Math.max(-5000, Number(storage.offsetMs) - 250); group = null; }),
      input("Línea 1 (solo con el diseño apagado)", "detailsTpl", "{title} — {artist}"),
      input("Línea 2 (solo con el diseño apagado)", "stateTpl", "{lyric}"),
      input("Texto en partes instrumentales", "instrumental", "🎵")),
    h(FormSection, { title: "Opciones" },
      sw("Mostrar «En pausa»", "showPaused"),
      sw("Mostrar la canción en la lista de miembros", "showSong"),
      sw("Título con enlace a Spotify", "linkTrack"),
      sw("Botón «Listen on Spotify»", "listenButton")),
    h(FormSection, { title: "Modo manual (si no detecta Spotify)" },
      input("Artista - Canción", "manualText", "Artista - Canción"),
      row("Empezar", "Toca justo cuando empiece la canción", function () { startManual(); redraw(function (n) { return n + 1; }); }),
      row("Detener", "Vuelve a la detección automática", function () { stopManual(); redraw(function (n) { return n + 1; }); })),
    h(FormText, { style: { margin: 16 } },
      "Deja Discord visible (pantalla dividida): Android puede congelar el plugin en segundo plano. " +
      "Apaga «Mostrar Spotify como tu estado» en Conexiones para que no tape la letra."));
}

function onLoad() {
  if (running) return;
  running = true; epoch++;
  nextPoll = 0; polling = false; tokenWait = 0;
  tickTimer = setInterval(tick, TICK_MS);
  tick();
}

function onUnload() {
  running = false; epoch++;
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
  try { clear(); } catch (e) { fail("Salir", e); }
  manual = null; track = null; clock = null; lyrics = null; group = null;
  token = null; connId = null; sends = []; lyricCache = {}; artCache = {};
}
var g={onLoad:typeof onLoad==="function"?onLoad:undefined,onUnload:typeof onUnload==="function"?onUnload:undefined,settings:typeof Settings==="function"?Settings:undefined};
return u.default=g,Object.defineProperty(u,"__esModule",{value:!0}),u
})({},vendetta.metro.common,vendetta.metro,vendetta.plugin,vendetta,vendetta.ui.components,vendetta.storage);