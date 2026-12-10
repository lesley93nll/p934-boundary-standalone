# p934-boundary: invisible wall around the map

Standalone: uses only the built-in ArcaneMP API. No HMP Foundations, no database, no other resource.
Drop the `p934-boundary` folder into `resources\` and it works.

## What it does
- **Wall:** invisible wall pieces (max. 500 m each) along the edge of the playable map. They stop players
  on foot, on a broom and on a beast.
- **Client check:** every player's own game keeps them inside the boundary. Whatever moves them (a broom,
  no-clip, a collision glitch), crossing the edge puts them straight back just inside it, so it feels like
  a wall. The check adapts to the distance from the edge: rare far away, every 15 ms close to it.
- **Safety net:** twice a second the server checks everyone's position. Anyone more than 50 m outside
  (for example someone who was already outside when the script started) is moved 30 m inside the wall.
- **Nobody is exempt:** no admin, whitelist or pass. Every 15 s the script turns collision back on for
  anyone another resource exempted, and rebuilds missing wall pieces.
- **No-clip:** if `hmp-admin` is installed, its no-clip stays on but is restarted from the edge, so it
  cannot go further. Without `hmp-admin` this simply does nothing.
- Applies to `Overland` only. Dungeons and other maps have their own coordinates and are left alone.

## Setting up the boundary (once)
The boundary is a polygon: corners in order along the edge of the map. With fewer than 3 corners it is off.

1. Join the server and type `boundary players` in the **server console** to see your id.
2. `boundary setup <id>`: you may now use `/boundary` in game until you disconnect. This does **not** let
   you through the wall.
3. Fly along the edge of the map and type `/boundary point` at every corner. While you build, the walls are
   red and visible and the safety net is paused. Corners may sit a bit outside the map: the point is that
   nobody can fly kilometres into the void.
4. `/boundary done`: the boundary is saved and switched on.

| Command (console: `boundary ...`, in game: `/boundary ...`) | |
|---|---|
| `status` | Shows whether the boundary is on, plus all corners. |
| `point` (console: `point <id>`) | Adds the current position as a corner. |
| `undo` / `clear` | Removes the last corner / all corners. |
| `build` / `done` | Build mode on / save and switch on. |
| `show [seconds]` | Makes the walls visible for a while (default 60 s). |
| `setup <id>`, `players` | Console only. |

Corners and settings are stored in `data\p934-boundary.json`. Copy that file along to another server and it
gets the same boundary.

## Settings in data\p934-boundary.json
| Key | Default | |
|---|---|---|
| `minZ` / `maxZ` | -300000 / 300000 | Bottom and top of the wall in cm. |
| `toleranceCm` | 5000 | Safety net: how far outside someone may be before the server moves them (50 m). |
| `pushInsideCm` | 3000 | Safety net: how far inside the wall they are placed (30 m). |
| `checkMs` | 500 | Server check interval. |
| `enforceMs` | 15000 | How often wall pieces and collision are verified. |
| `noclipResource` | "hmp-admin" | Resource whose no-clip is restarted at the edge. "" turns this off. |
| `message` | "You reached the edge..." | Chat message to the player. Empty = no message. |
| `areaId` | "Overland" | The map the boundary applies to. |

After changing the JSON file, type `restart p934-boundary` in the server console.
