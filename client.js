"use strict";
// p934-boundary (client): keeps the local player inside the boundary in their own game. Whatever moves
// them (walking, a broom, no-clip, a collision glitch), crossing the edge puts them straight back just
// inside it, so it feels like a wall.
//
// Cheap by design: the check interval adapts to the distance from the edge. Far from it, the player
// cannot reach it before the next check even at no-clip boost speed, so it runs rarely; near the edge it
// runs every 15 ms. Nothing runs at all when the boundary is off or the player is on another map.
//
// Optional no-clip support: no-clip in hmp-admin moves the player from its own stored position and would
// overwrite the correction. When that resource is present, its no-clip is restarted from the edge, so it
// stays on but cannot go further. Without it, this does nothing.
(() => {
  const RES = "p934-boundary";
  const INSIDE_CM = 300;        // put the player this far inside the edge (beyond half the wall thickness)
  const MAX_SPEED = 80000;      // cm/s assumed worst case (fast no-clip boost) for the adaptive interval
  const MIN_MS = 15, MAX_MS = 1000;

  const parse = (raw) => { if (typeof raw !== "string") return raw || {}; try { return JSON.parse(raw); } catch (_) { return {}; } };
  const quiet = (fn, fallback) => { try { return fn(); } catch (_) { return fallback; } };

  let poly = null;          // [{ x, y }] or null
  let on = false;           // the boundary applies to the map this player is on
  let noclipResource = "";  // resource whose no-clip we restart at the edge
  let noclip = null;        // its last "enabled" command, while no-clip is on
  let timer = null;
  let notified = 0;

  function schedule(ms) {
    if (timer) clearTimeout(timer);
    timer = on && poly ? setTimeout(check, ms) : null;
  }

  Events.on(`${RES}:zone`, (raw) => {
    const d = parse(raw);
    poly = Array.isArray(d.corners) && d.corners.length >= 3 ? d.corners.map((p) => ({ x: +p.x, y: +p.y })) : null;
    on = d.on === true;
    noclipResource = typeof d.noclip === "string" ? d.noclip : "";
    schedule(MIN_MS);
  });

  Events.on("hmp-admin:noclip", (raw) => {
    const d = parse(raw);
    noclip = d && d.enabled ? d : null;
    if (noclip) schedule(MIN_MS);
  });

  Events.on("resourceStop", (name) => { if (!name || name === RES) { on = false; schedule(0); } });

  function inside(pt) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i], b = poly[j];
      if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) c = !c;
    }
    return c;
  }

  function nearest(p) {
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

  function centroid() {
    let x = 0, y = 0;
    for (const p of poly) { x += p.x; y += p.y; }
    return { x: x / poly.length, y: y / poly.length };
  }

  function pushBack(pos, q) {
    let dx = q.x - pos.x, dy = q.y - pos.y, len = Math.hypot(dx, dy);
    if (len < 1) { const c = centroid(); dx = c.x - q.x; dy = c.y - q.y; len = Math.hypot(dx, dy) || 1; }
    let t = { x: q.x + (dx / len) * INSIDE_CM, y: q.y + (dy / len) * INSIDE_CM };
    if (!inside(t)) { const c = centroid(); t = { x: q.x + (c.x - q.x) * 0.02, y: q.y + (c.y - q.y) * 0.02 }; }
    quiet(() => LocalPlayer.clearVelocity());
    quiet(() => LocalPlayer.setPosition(t.x, t.y, pos.z));
    quiet(() => LocalPlayer.resetFall());
    if (noclip && noclipResource) quiet(() => Events.emitTo(noclipResource, "hmp-admin:noclip", JSON.stringify(noclip)));
    const now = Date.now();
    if (now - notified > 5000) {
      notified = now;
      quiet(() => Game.notify("You have reached the edge of the map."));
      quiet(() => Events.emitServer(`${RES}:pushed`, JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) })));
    }
  }

  function check() {
    timer = null;
    if (!on || !poly) return;
    const pos = quiet(() => LocalPlayer.getPosition(), null);
    if (!pos || !Number.isFinite(pos.x)) return schedule(MAX_MS);
    const { point, dist } = nearest(pos);
    if (!inside(pos)) { pushBack(pos, point); return schedule(MIN_MS); }
    // Time the player needs to reach the edge at worst-case speed, with a safety factor of 2.
    schedule(Math.max(MIN_MS, Math.min(MAX_MS, ((dist / MAX_SPEED) * 1000) / 2)));
  }

  Events.emitServer(`${RES}:ready`, {});
})();
