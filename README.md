# Cricket Challenge

A responsive browser-based 12-over cricket batting game built with **HTML5 Canvas**, **CSS**, and **vanilla JavaScript** (zero frameworks, zero external game engines, no server backend).

## Features

- **12-Over Limited-Overs Match:** 6 legal deliveries per over (72 legal balls maximum) and 10 wickets per innings.
- **Skill-Based Timing & Direction:** Read the bowler's line (`Off`, `Middle`, `Leg`) and pace (`Fast`, `Medium`, `Spin`), time your swing in the visible **Timing Window**, and choose the right shot direction.
- **Live Scoreboard:** Tracks runs, wickets, overs (`X.Y / 12.0`), balls remaining, wickets remaining, current run rate, personal best, and ball-by-ball chips for the current over.
- **Responsive Controls:** Keyboard arrow keys, mouse clicks on shot buttons or the pitch canvas, and touch-friendly mobile controls.
- **Synthesized Sound Effects:** Web Audio API bat-on-ball, boundary celebration, wicket rattle, and innings-over audio with a mute toggle (`M`).
- **Local Persistence:** Nickname, personal best, and a **LOCAL** top-10 leaderboard stored in `localStorage`.

---

## Controls

| Input | Action |
| :--- | :--- |
| `↑` / **Straight** button / Top of pitch | Straight loft / drive (best vs *Middle* stump; high reward, risky if mistimed) |
| `→` / **Off Side** button / Right of pitch | Off-side drive / cut (best vs *Off* stump deliveries) |
| `←` / **Leg Side** button / Left of pitch | Leg-side flick / pull (best vs *Leg* stump deliveries) |
| `↓` / **Defend** button / Bottom of pitch | Defensive block (low risk against any line; `0` or `1` run) |
| `P` or `Esc` | Pause / Resume match |
| `M` | Mute / Unmute sound effects |

---

## 12-Over Match Rules & Scoring Outcomes

- **Format:** 12 overs, 6 legal deliveries per over (`72` legal balls max), `10` wickets.
- **Innings End:** The innings ends immediately when all `10` wickets are lost or after `72` legal deliveries (`12.0` overs).
- **No Extras:** No wides or no-balls; every delivery counts as 1 legal ball.
- **Run Cap:** Maximum `6` runs per delivery (theoretical maximum score: `432` runs).
- **Wickets:** A wicket reduces remaining wickets by `1` and adds `0` runs.
- **Outcomes:**
  - `•` **Dot Ball (0 runs):** Solid defensive block, mistimed shot to a fielder, or leaving a ball outside off/leg stump.
  - `1`, `2`, `3` **Runs:** Good timing, off-line placement, or forced shots into the deep.
  - `4` **Boundary (4 runs):** Good timing on the ideal line, or perfect timing on an adjacent line.
  - `6` **Maximum (6 runs):** Perfect timing on the ideal line (or straight loft vs middle stump).
  - `W` **Wicket:** Complete miss or late/early swing on a straight delivery (Bowled), mistimed loft (Caught in the deep), or leaving a middle-stump ball.

---

## Project Structure & Architecture

```text
public/
├── index.html   # Start/nickname screen, match scoreboard & canvas stage, innings-over screen
├── style.css    # Responsive stadium UI, touch controls, and overlay styles
└── game.js      # Match rules engine, timing/direction evaluator, Canvas renderer, Web Audio, localStorage
```

### Current `localStorage` Implementation (Firebase-Ready)

All persistence is isolated inside `StorageService` in `public/game.js`:

- `cc_local_nickname_v1` — Stores the player's nickname locally.
- `cc_local_personal_best_v1` — Stores the player's highest local innings score.
- `cc_local_leaderboard_v1` — Stores the top 10 local innings entries (labelled **LOCAL** in the UI).
- `cc_local_muted_v1` — Persists the sound mute preference.

`StorageService` is intentionally decoupled from the match engine and Canvas renderer so **Firebase Authentication** and **Cloud Firestore** can be plugged in later without rewriting gameplay logic.

---

## Running Locally

Serve the `public` directory with any static HTTP server, for example:

```bash
python -m http.server 8080 -d public
```

Then open `http://localhost:8080` in your browser.
