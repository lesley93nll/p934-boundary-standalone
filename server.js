"use strict";
// p934-boundary (server): an invisible wall around the playable map. Standalone: it only uses the built-in
// ArcaneMP API (Collider, PlayerManager, Chat, Events, player.teleport) and one JSON file in data/.
// No database, no HMP Foundations, no other resource required.
//
// Three layers, nobody is exempt (no admin, whitelist or pass):
// 1. Wall: the boundary polygon is built from thin invisible Collider boxes of at most segmentLength.
//    A collider only streams to players within 2 km of its centre, so one giant shape would not work.
//    They stop players on foot, on a broom and on a beast.
// 2. Client check (client.js): every player's own game keeps them inside the polygon, so even no-clip
//    or a collision glitch ends at the edge.
// 3. Safety net (here): twice a second the server checks everyone's position and moves anyone who is
//    still well outside back inside (for example a player who was already outside when this started).
//
// Setup: corners live in data/p934-boundary.json and are recorded with the console or /boundary
// commands (see README.md). With fewer than 3 corners the boundary is off.
(() => {
  const fs = require("node:fs");
  const path = require("node:path");

  const RES = "p934-boundary";
  const DATA_DIR = path.resolve("data");
  const FILE = path.join(DATA_DIR, "p934-boundary.json");
  const LEGACY_FILE = path.join(DATA_DIR, "p934-grens.json"); // earlier Dutch version, read once
  const CHAT = { author: "Platform 9¾", color: 0xd4af37ff };

  const log = (...a) => console.info(...a);
  const warn = (...a) => console.warn(...a);
  const quiet = (fn, fallback) => { try { return fn(); } catch (_) { return fallback; } };

  // ------------------------------------------------------------------ settings
  const DEFAULTS = {
    areaId: "Overland",          // map the boundary applies to (dungeons and other maps have their own coordinates)
    corners: [],                 // [{ x, y }] in cm, in order along the edge: the ACTIVE boundary
    draft: [],                   // corners of an unfinished build; only replaces corners on "done"
    minZ: -300000,               // bottom of the wall (cm)
    maxZ: 300000,                // top of the wall (cm), high enough for brooms
    wallThickness: 300,          // wall thickness (cm)
    segmentLength: 50000,        // max length of one wall piece (cm)
    streamRange: 200000,         // how far players receive a wall piece (cm, engine max 200000)
    checkMs: 500,                // server position check interval
    toleranceCm: 5000,           // safety net: only act when someone is this far outside (50 m)
    pushInsideCm: 3000,          // safety net: place them this far inside the wall (30 m)
    cooldownMs: 3000,            // wait after a correction before checking that player again
    retryAfterFailMs: 30000,     // wait after a correction that did not land (e.g. overridden by no-clip)
    enforceMs: 15000,            // how often wall pieces and per-player collision are verified
    noclipResource: "hmp-admin", // optional: resource whose no-clip client.js restarts at the edge ("" = off)
    message: "You reached the edge of the map and were moved back inside.",
  };

  let S = loadSettings();
  let walls = [];                  // collider keys owned by this resource
  const setupPlayers = new Set();  // player ids allowed to use /boundary (granted from the console only)
  let buildMode = false;           // while building: walls visible, safety net paused
  let showUntil = 0;
  let showTimer = null;
  const cooldown = new Map();      // player id -> timestamp
  const sent = new Map();          // player id -> last zone state sent to that client
  let zoneVersion = 0;

  function okPoint(p) { return p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)); }

  function loadSettings() {
    for (const file of [FILE, LEGACY_FILE]) {
      try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        const s = { ...DEFAULTS };
        for (const k of Object.keys(DEFAULTS)) if (k in raw && typeof raw[k] === typeof DEFAULTS[k]) s[k] = raw[k];
        const pts = (a) => Array.isArray(a) ? a.filter(okPoint).map((p) => ({ x: Math.round(+p.x), y: Math.round(+p.y) })) : [];
        s.corners = pts(raw.corners);
        s.draft = pts(raw.draft);
        s.streamRange = Math.min(200000, Math.max(100, s.streamRange));
        s.segmentLength = Math.max(1000, s.segmentLength);
        if (s.maxZ <= s.minZ) { s.minZ = DEFAULTS.minZ; s.maxZ = DEFAULTS.maxZ; }
        if (file === LEGACY_FILE) { log("imported corners from data/p934-grens.json"); saveSettings(s); }
        return s;
      } catch (e) {
        if (e && e.code !== "ENOENT") warn(`could not read ${path.basename(file)}, using defaults: ${e.message}`);
      }
    }
    return { ...DEFAULTS, corners: [], draft: [] };
  }

  function saveSettings(s = S) {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
      fs.renameSync(tmp, FILE);
    } catch (e) { warn(`could not save data/p934-boundary.json: ${e.message}`); }
  }

  // ------------------------------------------------------------------ geometry (x/y only)
  const corners = () => S.corners;                          // the active boundary
  const wallCorners = () => (buildMode ? S.draft : S.corners); // what the walls show right now
  const isActive = () => !buildMode && S.corners.length >= 3;

  function inside(pt, poly) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i], b = poly[j];
      if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) c = !c;
    }
    return c;
  }

  function nearestOnBoundary(p, poly) {
    let best = null, bestD = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
      const q = { x: a.x + t * dx, y: a.y + t * dy };
      const d = Math.hypot(q.x - p.x, q.y - p.y);
      if (d < bestD) { bestD = d; best = q; }
    }
    return { point: best, dist: bestD };
  }

  function centroid(poly) {
    let x = 0, y = 0;
    for (const p of poly) { x += p.x; y += p.y; }
    return { x: x / poly.length, y: y / poly.length };
  }

  function edgesCross(poly) {
    const n = poly.length;
    const ccw = (a, b, c) => (c.y - a.y) * (b.x - a.x) - (b.y - a.y) * (c.x - a.x);
    const hit = (a, b, c, d) => (ccw(a, c, d) > 0) !== (ccw(b, c, d) > 0) && (ccw(a, b, c) > 0) !== (ccw(a, b, d) > 0);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue; // neighbours share a corner
      if (hit(poly[i], poly[(i + 1) % n], poly[j], poly[(j + 1) % n])) return true;
    }
    return false;
  }

  // A safe spot just inside the boundary, as close as possible to where the player is.
  function safeSpot(p, poly) {
    const { point } = nearestOnBoundary(p, poly);
    let dx = point.x - p.x, dy = point.y - p.y, len = Math.hypot(dx, dy);
    if (len < 1) { const c = centroid(poly); dx = c.x - point.x; dy = c.y - point.y; len = Math.hypot(dx, dy) || 1; }
    const target = { x: point.x + (dx / len) * S.pushInsideCm, y: point.y + (dy / len) * S.pushInsideCm };
    if (inside(target, poly)) return target;
    const c = centroid(poly); // narrow corner or odd shape: slide towards the middle until inside
    for (let f = 0.1; f <= 1; f += 0.1) {
      const t = { x: point.x + (c.x - point.x) * f, y: point.y + (c.y - point.y) * f };
      if (inside(t, poly)) return t;
    }
    return c;
  }

  // ------------------------------------------------------------------ walls
  function clearWalls() {
    for (const key of walls) quiet(() => Collider.destroy(key));
    walls = [];
  }

  function buildWalls() {
    clearWalls();
    const poly = wallCorners();
    if (poly.length >= 3) {
      const height = S.maxZ - S.minZ;
      const midZ = (S.maxZ + S.minZ) / 2;
      const options = {
        blocks: ["characters"],
        color: buildMode || Date.now() < showUntil ? { r: 1, g: 0.2, b: 0.2, a: 0.35 } : null,
        streamRange: S.streamRange,
      };
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len < 1) continue;
        const parts = Math.ceil(len / S.segmentLength);
        const yaw = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
        for (let k = 0; k < parts; k++) {
          const t = (k + 0.5) / parts;
          const key = `${RES}:${i}:${k}`;
          try {
            Collider.create(key, {
              type: "box",
              center: { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: midZ },
              size: { x: len / parts + S.wallThickness, y: S.wallThickness, z: height }, // + thickness: no gaps at corners
              yaw,
            }, options);
            walls.push(key);
          } catch (e) { warn(`wall piece ${key} failed: ${e.message}`); }
        }
      }
    }
    syncAll();
    return walls.length;
  }

  // Nobody passes: turn collision back on for anyone another resource exempted, and rebuild missing pieces.
  function enforceWalls() {
    if (!isActive()) return;
    const players = quiet(() => PlayerManager.getAll(), []) || [];
    let missing = false;
    for (const key of walls) {
      const c = quiet(() => Collider.get(key), undefined);
      if (!c || !quiet(() => c.valid, false)) { missing = true; break; }
      for (const p of players) {
        if (quiet(() => c.hasCollisionFor(p), true) === false) {
          quiet(() => c.setCollisionFor(p, true));
          warn(`collision for ${nameOf(p)} was off on ${key}, turned back on`);
        }
      }
    }
    if (missing) { warn("wall pieces were missing, rebuilt"); buildWalls(); }
  }

  // ------------------------------------------------------------------ boundary to the clients
  function sendZone(p, onMap, force) {
    const id = quiet(() => p.id, null);
    if (id == null) return;
    const active = isActive();
    const on = !!onMap && active;
    const key = `${zoneVersion}|${on}`;
    if (!force && sent.get(id) === key) return;
    sent.set(id, key);
    quiet(() => p.emit(`${RES}:zone`, JSON.stringify({ on, corners: active ? corners() : [], noclip: S.noclipResource || "" })));
  }

  const onMapOf = (loc) => !!loc && (!S.areaId || loc.areaId === S.areaId);

  function syncAll() {
    zoneVersion++;
    for (const p of quiet(() => PlayerManager.getAll(), []) || []) sendZone(p, onMapOf(quiet(() => p.location(), null)));
  }

  // ------------------------------------------------------------------ safety net
  const nameOf = (p) => quiet(() => String(p.nickname || `#${p.id}`), "?");

  function checkPlayers() {
    const active = isActive();
    const poly = corners();
    const now = Date.now();
    for (const p of quiet(() => PlayerManager.getAll(), []) || []) {
      const id = quiet(() => p.id, null);
      if (id == null) continue;
      const loc = quiet(() => p.location(), null); // null while loading or travelling
      const onMap = onMapOf(loc);
      sendZone(p, onMap);
      if (!active || !onMap || (cooldown.get(id) || 0) > now) continue;
      const pos = quiet(() => p.position, null);
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue;
      if (inside(pos, poly)) continue;
      const { dist } = nearestOnBoundary(pos, poly);
      if (dist <= S.toleranceCm) continue;

      const spot = safeSpot(pos, poly);
      cooldown.set(id, now + S.cooldownMs);
      try {
        p.teleport(spot.x, spot.y, pos.z, { snapToGround: true, groundSnapDistance: 100000 });
        log(`${nameOf(p)} was ${Math.round(dist / 100)} m outside the boundary, moved back inside`);
        if (S.message) quiet(() => Chat.sendToPlayer(p, S.message, CHAT));
      } catch (e) { warn(`moving ${nameOf(p)} back failed: ${e.message}`); }
    }
  }

  // ------------------------------------------------------------------ commands
  function status() {
    const poly = corners();
    return [
      `boundary: ${isActive() ? "ON" : buildMode ? "BUILD MODE (boundary paused for everyone until done or cancel)" : "OFF (fewer than 3 corners)"}`,
      `active corners: ${poly.length}, wall pieces: ${walls.length}, map: ${S.areaId || "all"}`,
      ...poly.map((p, i) => `  ${i + 1}: x ${p.x}  y ${p.y}`),
      ...(S.draft.length ? [`unfinished draft: ${S.draft.length} corners (build to continue, cancel to discard)`] : []),
    ];
  }

  // Build mode edits a draft. The active boundary in corners only changes on "done", so a restart
  // halfway through a build always comes back with the last finished boundary, switched on.
  function startBuild() {
    if (!S.draft.length) S.draft = S.corners.map((p) => ({ ...p }));
    saveSettings();
    if (!buildMode) { buildMode = true; buildWalls(); }
    return `Build mode on: draft with ${S.draft.length} corners shown in red, boundary paused for everyone. Finish with: done (or cancel)`;
  }

  function addCorner(player) {
    const pos = quiet(() => player.position, null);
    if (!pos) return "No position available.";
    const loc = quiet(() => player.location(), null);
    if (S.areaId && (!loc || loc.areaId !== S.areaId)) return `You are not on ${S.areaId}.`;
    buildMode = true; // "point" outside build mode starts a new draft (or continues a saved one)
    S.draft = [...S.draft, { x: Math.round(pos.x), y: Math.round(pos.y) }];
    saveSettings();
    buildWalls();
    return `Draft corner ${S.draft.length} added (x ${Math.round(pos.x)}, y ${Math.round(pos.y)}).`;
  }

  function editDraft(fn, text) {
    if (!buildMode) return "Not in build mode. Start with: build";
    S.draft = fn(S.draft);
    saveSettings();
    buildWalls();
    return text();
  }

  function finish() {
    if (!buildMode) return "Not in build mode; the active boundary is unchanged.";
    const poly = S.draft;
    if (poly.length < 3) return "At least 3 corners are needed.";
    if (edgesCross(poly)) return "The edges cross each other. Record the corners in order along the edge (use undo or clear).";
    S.corners = poly.map((p) => ({ ...p }));
    S.draft = [];
    saveSettings();
    buildMode = false;
    const n = buildWalls();
    checkPlayers();
    return `Boundary active: ${S.corners.length} corners, ${n} wall pieces. Anyone outside is moved back inside.`;
  }

  function cancel() {
    S.draft = [];
    saveSettings();
    if (buildMode) { buildMode = false; buildWalls(); checkPlayers(); }
    return `Draft discarded. Active boundary: ${S.corners.length} corners (${isActive() ? "ON" : "OFF"}).`;
  }

  function show(seconds) {
    const sec = Math.max(5, Math.min(600, Number(seconds) || 60));
    showUntil = Date.now() + sec * 1000;
    buildWalls();
    if (showTimer) clearTimeout(showTimer);
    showTimer = setTimeout(() => { showTimer = null; if (!buildMode) buildWalls(); }, sec * 1000 + 50);
    return `Walls visible for ${sec} s.`;
  }

  const HELP = "commands: status | build | point | undo | clear | done | cancel | show [seconds]";

  function command(args, player) {
    switch (String(args[0] || "help").toLowerCase()) {
      case "status": return status();
      case "build": return startBuild();
      case "point": {
        const target = player || quiet(() => PlayerManager.getById(Number(args[1])), null);
        return target ? addCorner(target) : "Usage: boundary point <player id>";
      }
      case "undo": return editDraft((d) => d.slice(0, -1), () => `Last draft corner removed, ${S.draft.length} left.`);
      case "clear": return editDraft(() => [], () => "Draft cleared. Add corners with: point");
      case "done": return finish();
      case "cancel": return cancel();
      case "show": return show(args[1]);
      default:
        return [...status(), HELP, ...(player ? [] : ["console only: boundary setup <player id> | boundary players"])];
    }
  }

  const reply = (lines, player) => {
    for (const line of [].concat(lines)) {
      if (player) quiet(() => Chat.sendToPlayer(player, line, { author: "boundary" }));
      else log(line);
    }
  };

  // Server console: only whoever runs the server.
  Events.on("consoleCommand", (cmd, args) => {
    if (String(cmd).toLowerCase() !== "boundary") return;
    args = (args || []).map(String);
    const sub = String(args[0] || "").toLowerCase();
    if (sub === "setup") {
      const p = quiet(() => PlayerManager.getById(Number(args[1])), null);
      if (!p) return reply("Usage: boundary setup <player id>  (ids: boundary players)");
      setupPlayers.add(p.id);
      reply(`${nameOf(p)} may use /boundary until they disconnect.`);
      return reply(`You may now set up the boundary. Type /boundary for the commands.`, p);
    }
    if (sub === "players") {
      const all = quiet(() => PlayerManager.getAll(), []) || [];
      return reply(all.length ? all.map((p) => `${p.id}: ${nameOf(p)}`) : "nobody online");
    }
    reply(command(args, null));
  });

  // In game: only for players granted setup from the console. This never lets anyone through the wall.
  Events.on("chatCommand", (player, message, cmd, args) => {
    if (String(cmd).toLowerCase() !== "boundary" || !setupPlayers.has(player.id)) return;
    reply(command((args || []).map(String), player), player);
  });

  Events.onClient(`${RES}:ready`, (player) => sendZone(player, onMapOf(quiet(() => player.location(), null)), true));

  // client.js reports (at most every 5 s per player) that it held someone at the edge: proof in the log.
  const lastPushLog = new Map();
  Events.onClient(`${RES}:pushed`, (player, raw) => {
    const now = Date.now();
    if (now - (lastPushLog.get(player.id) || 0) < 4000) return; // a modified client cannot flood the log
    lastPushLog.set(player.id, now);
    let d = {};
    try { d = typeof raw === "string" ? JSON.parse(raw) : raw || {}; } catch (_) {}
    const xy = Number.isFinite(d.x) && Number.isFinite(d.y) ? ` near x ${d.x} y ${d.y}` : "";
    log(`${nameOf(player)} reached the edge${xy} and was held inside`);
  });

  Events.on("playerTeleportCompleted", (player, requestId, status) => {
    if (status === 0 || !cooldown.has(player.id)) return;
    cooldown.set(player.id, Date.now() + S.retryAfterFailMs); // overridden (e.g. by no-clip): client.js handles it
  });

  Events.on("playerDisconnected", (player) => {
    setupPlayers.delete(player.id);
    cooldown.delete(player.id);
    sent.delete(player.id);
    lastPushLog.delete(player.id);
  });

  // ------------------------------------------------------------------ start and stop
  if (S.corners.length >= 3 && edgesCross(S.corners)) warn("the saved corners have crossing edges; the boundary may not match the map");
  const n = buildWalls();
  const checkTimer = setInterval(checkPlayers, Math.max(100, S.checkMs));
  const enforceTimer = setInterval(enforceWalls, Math.max(1000, S.enforceMs));
  checkPlayers(); // players who were already outside before this started

  Events.on("resourceStop", (name) => {
    if (name && name !== RES) return;
    clearInterval(checkTimer); clearInterval(enforceTimer); if (showTimer) clearTimeout(showTimer);
    clearWalls();
  });

  if (S.corners.length >= 3) log(`boundary active: ${S.corners.length} corners, ${n} wall pieces`);
  else log("boundary is OFF: fewer than 3 corners. Type 'boundary' in the console for the commands.");
})();
