# Cricket Challenge

A responsive browser-based 12-over cricket batting game built with **HTML5 Canvas**, **CSS**, **vanilla JavaScript**, **Firebase Anonymous Authentication**, and **Cloud Firestore**.

## Features

- **12-Over Limited-Overs Match:** 6 legal deliveries per over (72 legal balls maximum) and 10 wickets per innings.
- **Skill-Based Timing & Direction:** Read the bowler's line (`Off`, `Middle`, `Leg`) and pace (`Fast`, `Medium`, `Spin`), time your swing in the visible **Timing Window**, and choose the right shot direction.
- **Live Scoreboard:** Tracks runs, wickets, overs (`X.Y / 12.0`), balls remaining, wickets remaining, current run rate, personal best, and ball-by-ball chips for the current over.
- **Responsive Controls:** Keyboard arrow keys, mouse clicks on shot buttons or the pitch canvas, and touch-friendly mobile controls.
- **Synthesized Sound Effects:** Web Audio API bat-on-ball, boundary celebration, wicket rattle, and innings-over audio with a mute toggle (`M`).
- **Cloud Global Leaderboard:** Real-time top-10 global leaderboard powered by Firebase Anonymous Auth and Cloud Firestore, with graceful `CLOUD` / `OFFLINE` fallback.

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

## Cloud Architecture & Data Model

```text
public/
├── index.html   # Start/nickname screen, match scoreboard & canvas stage, innings-over screen
├── style.css    # Responsive stadium UI, CLOUD/OFFLINE status pills, and overlay styles
├── firebase.js  # Firebase initialization, Anonymous Auth, Firestore transaction & top-10 listener
└── game.js      # Match rules engine, timing/direction evaluator, Canvas renderer, Web Audio, localStorage
```

### Firebase Services Used (Spark-Compatible)
1. **Firebase Anonymous Authentication (`public/firebase.js`):**
   - Signs players in anonymously on startup and retains their UID across reloads using browser persistence.
2. **Cloud Firestore (`leaderboard` collection):**
   - Document ID: the authenticated user's `uid` (never the nickname).
   - Fields per document:
     - `playerName` (`string`, `1–20` characters)
     - `bestScore` (`integer`, `0–432`)
     - `updatedAt` (`serverTimestamp()`, validated against `request.time`)
   - **Transaction-Safe Saves:** Scores are saved **only** when an innings completes, using `runTransaction` to ensure a lower score never overwrites a higher `bestScore`.
   - **Real-Time Top-10 Query:** Subscribes to `leaderboard` ordered by `bestScore` descending (`limit(10)`) and unsubscribes on `beforeunload` / `pagehide`.
3. **Local Fallback (`localStorage`):**
   - Nickname (`cc_local_nickname_v1`), local personal best (`cc_local_personal_best_v1`), and mute preference (`cc_local_muted_v1`) remain stored locally. Local scores are never automatically migrated to Firestore.

### Security Limitations
- Because players sign in anonymously without verified accounts, clearing browser storage creates a new anonymous `uid`.
- Firestore security rules (`firestore.rules`) enforce UID ownership, exact field schema, `playerName` length (`1–20`), `bestScore` bounds (`0–432`), monotonic score increases (`bestScore > resource.data.bestScore`), `updatedAt == request.time`, and deny deletes. However, client-side gameplay cannot prevent a determined user from tampering with JavaScript in DevTools without a server-authoritative game engine.

---

## Local Testing Steps

1. Start a local static server from the project root:
   ```bash
   python -m http.server 8080 -d public
   ```
2. Open `http://localhost:8080` in your browser.
3. Verify the top-right status pill transitions from `SYNCING...` to `CLOUD`.
4. Enter a nickname (`1–20` chars) and complete an innings to verify your score appears on the global `leaderboard`.
5. Open a second browser/incognito window at `http://localhost:8080` to verify real-time two-browser leaderboard synchronization.
