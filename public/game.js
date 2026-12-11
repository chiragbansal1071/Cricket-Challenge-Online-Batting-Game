/**
 * Cricket Challenge — 12-Over Limited-Overs Batting Game
 *
 * Architecture Note (Future Firebase Readiness):
 * - All persistence (player nickname, personal best, local leaderboard, mute setting)
 *   is isolated inside `StorageService` below.
 * - When connecting Firebase Authentication & Firestore later, replace or extend
 *   `StorageService` methods with Firebase Auth user profiles and Firestore queries
 *   without changing the core match engine or Canvas renderer.
 */

(() => {
  'use strict';

  // =========================================================================
  // 1. MATCH CONSTANTS & RULES (12-Over Classroom Format)
  // =========================================================================
  const MATCH_RULES = Object.freeze({
    MAX_OVERS: 12,
    BALLS_PER_OVER: 6,
    MAX_LEGAL_BALLS: 12 * 6, // 72 legal deliveries maximum
    MAX_WICKETS: 10,         // Innings ends when all 10 wickets are lost
    MAX_RUNS_PER_BALL: 6,    // Capped at 6 runs per delivery (no extras/no-balls; max 432)
  });

  // Timing thresholds along normalized ball progress [0.0 (bowler) -> 1.0 (stumps)]
  const TIMING = Object.freeze({
    SWEET_SPOT: 0.84,
    PERFECT_TOLERANCE: 0.065, // |diff| <= 0.065 => Perfect timing
    GOOD_TOLERANCE: 0.135,    // |diff| <= 0.135 => Good timing
    MISHIT_TOLERANCE: 0.23,   // |diff| <= 0.23  => Early / Late mishit
    MIN_SWING_PROGRESS: 0.35, // Ignore accidental taps before bowler releases/mid-pitch
  });

  // Central Difficulty Configuration (controls bowling speed, movement, selection,
  // timing window, fielder reaction/speed/radii, shot accuracy & wicket risk)
  const DIFFICULTY_LEVELS = Object.freeze({
    easy: {
      label: 'Easy',
      description: 'Slower pace, gentler swing/spin, wider timing window, slower fielders.',
      speedMult: 1.25,
      timingMult: 1.28,
      curveMult: 0.65,
      fielderSpeedMult: 0.78,
      reactionDelayMs: 210,
      catchRadius: 54,
      stopRadius: 46,
      accuracyMod: 4,
      mishitExtraWicketChance: 0,
      bowlingWeights: { fast: 20, spin: 35, swing: 20, yorker: 12, bouncer: 13 },
    },
    medium: {
      label: 'Medium',
      description: 'Moderate speed, noticeable swing/spin, normal timing window & balanced AI.',
      speedMult: 1.0,
      timingMult: 1.0,
      curveMult: 1.0,
      fielderSpeedMult: 1.0,
      reactionDelayMs: 150,
      catchRadius: 72,
      stopRadius: 60,
      accuracyMod: 0,
      mishitExtraWicketChance: 0.12,
      bowlingWeights: { fast: 24, spin: 22, swing: 22, yorker: 16, bouncer: 16 },
    },
    hard: {
      label: 'Hard',
      description: 'Faster bowling, sharper curve, narrower timing, more yorkers/bouncers & quicker fielders.',
      speedMult: 0.86,
      timingMult: 0.84,
      curveMult: 1.25,
      fielderSpeedMult: 1.22,
      reactionDelayMs: 115,
      catchRadius: 84,
      stopRadius: 70,
      accuracyMod: -3,
      mishitExtraWicketChance: 0.35,
      bowlingWeights: { fast: 22, spin: 18, swing: 20, yorker: 22, bouncer: 18 },
    },
    expert: {
      label: 'Expert',
      description: 'Challenging & strategic bowling, tight timing window, fast & smart fielding AI.',
      speedMult: 0.76,
      timingMult: 0.72,
      curveMult: 1.45,
      fielderSpeedMult: 1.38,
      reactionDelayMs: 90,
      catchRadius: 94,
      stopRadius: 78,
      accuracyMod: -6,
      mishitExtraWicketChance: 0.55,
      bowlingWeights: { fast: 22, spin: 16, swing: 20, yorker: 23, bouncer: 19 },
    },
  });

  const DELIVERY_LINES = ['off', 'middle', 'leg'];

  // Configurable 5-type bowling system (speeds, movement, bounce & timing modifiers)
  const BOWLING_CONFIG = [
    {
      id: 'fast',
      name: 'Fast',
      durationMs: 1020,
      length: 'good',
      curveMode: 'none',
      curveAmount: 0,
      bounceAt: 0.56,
      bounceLift: 9,
      sweetOffset: 0,
      timingMult: 0.85,
      lateTimingPenalty: 1.0,
      color: '#f8fafc',
      hint: 'High speed, straight seam — react fast!',
    },
    {
      id: 'spin',
      name: 'Spin',
      durationMs: 1620,
      length: 'good',
      curveMode: 'spin',
      curveAmount: 28,
      bounceAt: 0.52,
      bounceLift: 13,
      sweetOffset: 0,
      timingMult: 1.0,
      lateTimingPenalty: 1.0,
      color: '#7dd3fc',
      hint: 'Slower pace, turns sharply after pitching',
    },
    {
      id: 'swing',
      name: 'Swing',
      durationMs: 1240,
      length: 'full',
      curveMode: 'swing',
      curveAmount: 22,
      bounceAt: 0.64,
      bounceLift: 11,
      sweetOffset: 0,
      timingMult: 0.95,
      lateTimingPenalty: 1.0,
      color: '#fde047',
      hint: 'Moves laterally in the air',
    },
    {
      id: 'yorker',
      name: 'Yorker',
      durationMs: 1080,
      length: 'full',
      curveMode: 'none',
      curveAmount: 0,
      bounceAt: 0.82,
      bounceLift: 5,
      sweetOffset: 0.03,
      timingMult: 0.88,
      lateTimingPenalty: 0.72,
      color: '#fb923c',
      hint: 'Full at the toes — late swings risk Bowled!',
    },
    {
      id: 'bouncer',
      name: 'Bouncer',
      durationMs: 1180,
      length: 'short',
      curveMode: 'none',
      curveAmount: 0,
      bounceAt: 0.34,
      bounceLift: 25,
      sweetOffset: -0.02,
      timingMult: 0.92,
      lateTimingPenalty: 1.0,
      color: '#f87171',
      hint: 'Short-pitched riser — Pull (←), Cut (→), or Duck/Defend (↓)',
    },
  ];

  // Field Placement Presets (9 outfielders + Bowler + Wicketkeeper = 11)
  // Coordinates are normalized (0..1) on the 900x520 canvas
  const FIELD_PRESETS = {
    attacking: {
      label: 'Attacking Field',
      positions: [
        { name: 'Slip', nx: 0.57, ny: 0.85, role: 'ring' },
        { name: 'Gully', nx: 0.65, ny: 0.78, role: 'ring' },
        { name: 'Point', nx: 0.72, ny: 0.66, role: 'ring' },
        { name: 'Cover', nx: 0.72, ny: 0.48, role: 'ring' },
        { name: 'Mid-Off', nx: 0.59, ny: 0.34, role: 'ring' },
        { name: 'Mid-On', nx: 0.41, ny: 0.34, role: 'ring' },
        { name: 'Midwicket', nx: 0.28, ny: 0.48, role: 'ring' },
        { name: 'Square Leg', nx: 0.27, ny: 0.68, role: 'ring' },
        { name: 'Fine Leg', nx: 0.37, ny: 0.84, role: 'ring' },
      ],
    },
    balanced: {
      label: 'Balanced Field',
      positions: [
        { name: 'Point', nx: 0.72, ny: 0.69, role: 'ring' },
        { name: 'Cover', nx: 0.70, ny: 0.48, role: 'ring' },
        { name: 'Mid-Off', nx: 0.59, ny: 0.34, role: 'ring' },
        { name: 'Mid-On', nx: 0.41, ny: 0.34, role: 'ring' },
        { name: 'Square Leg', nx: 0.27, ny: 0.69, role: 'ring' },
        { name: 'Long-Off', nx: 0.67, ny: 0.16, role: 'deep' },
        { name: 'Long-On', nx: 0.33, ny: 0.16, role: 'deep' },
        { name: 'Deep Cover', nx: 0.86, ny: 0.38, role: 'deep' },
        { name: 'Deep Midwicket', nx: 0.15, ny: 0.38, role: 'deep' },
      ],
    },
    defensive: {
      label: 'Defensive Field',
      positions: [
        { name: 'Mid-Off', nx: 0.59, ny: 0.37, role: 'ring' },
        { name: 'Mid-On', nx: 0.41, ny: 0.37, role: 'ring' },
        { name: 'Point', nx: 0.74, ny: 0.65, role: 'ring' },
        { name: 'Long-Off', nx: 0.64, ny: 0.14, role: 'deep' },
        { name: 'Long-On', nx: 0.36, ny: 0.14, role: 'deep' },
        { name: 'Deep Cover', nx: 0.87, ny: 0.36, role: 'deep' },
        { name: 'Deep Point', nx: 0.86, ny: 0.66, role: 'deep' },
        { name: 'Deep Midwicket', nx: 0.13, ny: 0.36, role: 'deep' },
        { name: 'Deep Square', nx: 0.14, ny: 0.66, role: 'deep' },
      ],
    },
  };

  // =========================================================================
  // 2. LOCAL STORAGE SERVICE (Firebase Auth / Firestore Hook Point)
  // =========================================================================
  const STORAGE_KEYS = Object.freeze({
    NICKNAME: 'cc_local_nickname_v1',
    PERSONAL_BEST: 'cc_local_personal_best_v1',
    LEADERBOARD: 'cc_local_leaderboard_v1',
    MUTED: 'cc_local_muted_v1',
    DIFFICULTY: 'cc_local_difficulty_v1',
  });

  const StorageService = {
    // Future Firebase hook: replace with firebase.auth().currentUser?.displayName
    getNickname() {
      return localStorage.getItem(STORAGE_KEYS.NICKNAME) || '';
    },

    saveNickname(name) {
      localStorage.setItem(STORAGE_KEYS.NICKNAME, name);
    },

    // Future Firebase hook: fetch user's best score document from Firestore
    getPersonalBest() {
      const raw = localStorage.getItem(STORAGE_KEYS.PERSONAL_BEST);
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },

    savePersonalBest(record) {
      localStorage.setItem(STORAGE_KEYS.PERSONAL_BEST, JSON.stringify(record));
    },

    // Future Firebase hook: query Firestore `leaderboard` collection ordered by runs desc
    getLeaderboard() {
      const raw = localStorage.getItem(STORAGE_KEYS.LEADERBOARD);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },

    recordInningsResult(entry) {
      const currentPB = this.getPersonalBest();
      const isNewPB =
        !currentPB ||
        entry.runs > currentPB.runs ||
        (entry.runs === currentPB.runs && entry.wickets < currentPB.wickets);

      if (isNewPB) {
        this.savePersonalBest(entry);
      }

      const board = this.getLeaderboard();
      board.push(entry);
      // Sort by highest runs, then fewer wickets lost, then fewer balls faced
      board.sort((a, b) => {
        if (b.runs !== a.runs) return b.runs - a.runs;
        if (a.wickets !== b.wickets) return a.wickets - b.wickets;
        return a.balls - b.balls;
      });
      const trimmed = board.slice(0, 10);
      localStorage.setItem(STORAGE_KEYS.LEADERBOARD, JSON.stringify(trimmed));

      return { isNewPB, leaderboard: trimmed };
    },

    isMuted() {
      return localStorage.getItem(STORAGE_KEYS.MUTED) === 'true';
    },

    setMuted(muted) {
      localStorage.setItem(STORAGE_KEYS.MUTED, String(Boolean(muted)));
    },

    getDifficulty() {
      const saved = localStorage.getItem(STORAGE_KEYS.DIFFICULTY);
      return DIFFICULTY_LEVELS[saved] ? saved : 'medium';
    },

    saveDifficulty(diff) {
      if (DIFFICULTY_LEVELS[diff]) {
        localStorage.setItem(STORAGE_KEYS.DIFFICULTY, diff);
      }
    },
  };

  // =========================================================================
  // 3. WEB AUDIO SYNTHESIZER (Zero External Paid Assets)
  // =========================================================================
  const SoundFX = {
    ctx: null,
    muted: StorageService.isMuted(),

    ensureContext() {
      if (this.muted) return null;
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          this.ctx = new AudioCtx();
        }
      }
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => { });
      }
      return this.ctx;
    },

    playTone(freq, duration, type = 'sine', gainVal = 0.14, delay = 0) {
      const ctx = this.ensureContext();
      if (!ctx) return;

      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    },

    batHit(runs) {
      if (runs >= 4) {
        // Crisp sweet-spot crack + celebratory chord
        this.playTone(220, 0.09, 'triangle', 0.25);
        this.playTone(523.25, 0.18, 'sine', 0.12, 0.06);
        this.playTone(659.25, 0.22, 'sine', 0.12, 0.13);
        if (runs === 6) {
          this.playTone(783.99, 0.28, 'sine', 0.14, 0.2);
          this.playTone(1046.5, 0.35, 'triangle', 0.12, 0.27);
        }
      } else if (runs > 0) {
        this.playTone(195, 0.08, 'triangle', 0.18);
        this.playTone(440, 0.12, 'sine', 0.08, 0.04);
      } else {
        // Soft defensive thud
        this.playTone(125, 0.07, 'sine', 0.12);
      }
    },

    wicket() {
      // Stump rattle + descending out tone
      this.playTone(300, 0.08, 'square', 0.14);
      this.playTone(220, 0.14, 'sawtooth', 0.12, 0.07);
      this.playTone(140, 0.3, 'sawtooth', 0.12, 0.18);
    },

    inningsOver() {
      this.playTone(440, 0.16, 'triangle', 0.12, 0);
      this.playTone(554.37, 0.16, 'triangle', 0.12, 0.14);
      this.playTone(659.25, 0.3, 'triangle', 0.15, 0.28);
    },
  };

  // =========================================================================
  // 4. DOM REFERENCES
  // =========================================================================
  const dom = {
    startScreen: document.getElementById('startScreen'),
    matchScreen: document.getElementById('matchScreen'),
    gameOverScreen: document.getElementById('gameOverScreen'),

    playerBadge: document.getElementById('playerBadge'),
    cloudStatusBadge: document.getElementById('cloudStatusBadge'),
    muteBtn: document.getElementById('muteBtn'),
    muteIcon: document.getElementById('muteIcon'),
    muteText: document.getElementById('muteText'),
    fieldBtn: document.getElementById('fieldBtn'),
    pauseBtn: document.getElementById('pauseBtn'),
    homeBtn: document.getElementById('homeBtn'),

    fieldModal: document.getElementById('fieldModal'),
    fieldModeStatus: document.getElementById('fieldModeStatus'),
    closeFieldModalBtn: document.getElementById('closeFieldModalBtn'),
    fieldDiagramCanvas: document.getElementById('fieldDiagramCanvas'),

    startForm: document.getElementById('startForm'),
    nicknameInput: document.getElementById('nicknameInput'),
    nicknameError: document.getElementById('nicknameError'),
    difficultyDesc: document.getElementById('difficultyDesc'),
    startPersonalBest: document.getElementById('startPersonalBest'),
    startLeaderboardList: document.getElementById('startLeaderboardList'),
    startLeaderboardPill: document.getElementById('startLeaderboardPill'),
    startLeaderboardNote: document.getElementById('startLeaderboardNote'),

    scoreRuns: document.getElementById('scoreRuns'),
    scoreWickets: document.getElementById('scoreWickets'),
    scoreOvers: document.getElementById('scoreOvers'),
    scoreDifficulty: document.getElementById('scoreDifficulty'),
    scoreStatus: document.getElementById('scoreStatus'),
    statBallsLeft: document.getElementById('statBallsLeft'),
    statWicketsLeft: document.getElementById('statWicketsLeft'),
    statRunRate: document.getElementById('statRunRate'),
    statPersonalBest: document.getElementById('statPersonalBest'),
    overBalls: document.getElementById('overBalls'),

    canvas: document.getElementById('pitchCanvas'),
    outcomeBanner: document.getElementById('outcomeBanner'),
    pauseOverlay: document.getElementById('pauseOverlay'),
    resumeBtn: document.getElementById('resumeBtn'),
    restartMatchBtn: document.getElementById('restartMatchBtn'),
    ballTelemetry: document.getElementById('ballTelemetry'),
    guidanceText: document.getElementById('guidanceText'),

    hudTimingBox: document.getElementById('hudTimingBox'),
    hudTimingBadge: document.getElementById('hudTimingBadge'),
    hudAccuracyBadge: document.getElementById('hudAccuracyBadge'),
    hudTimingGood: document.getElementById('hudTimingGood'),
    hudTimingPerfect: document.getElementById('hudTimingPerfect'),
    hudTimingNeedle: document.getElementById('hudTimingNeedle'),

    shotButtons: {
      up: document.getElementById('btnShotUp'),
      down: document.getElementById('btnShotDown'),
      left: document.getElementById('btnShotLeft'),
      right: document.getElementById('btnShotRight'),
    },

    newRecordBadge: document.getElementById('newRecordBadge'),
    inningsEndReason: document.getElementById('inningsEndReason'),
    finalScore: document.getElementById('finalScore'),
    finalOvers: document.getElementById('finalOvers'),
    cloudSaveStatus: document.getElementById('cloudSaveStatus'),
    finalRunRate: document.getElementById('finalRunRate'),
    finalBoundaries: document.getElementById('finalBoundaries'),
    finalDots: document.getElementById('finalDots'),
    finalPersonalBest: document.getElementById('finalPersonalBest'),
    endLeaderboardList: document.getElementById('endLeaderboardList'),
    endLeaderboardPill: document.getElementById('endLeaderboardPill'),
    endLeaderboardNote: document.getElementById('endLeaderboardNote'),
    playAgainBtn: document.getElementById('playAgainBtn'),
    changePlayerBtn: document.getElementById('changePlayerBtn'),
  };

  const ctx = dom.canvas.getContext('2d');

  // =========================================================================
  // 5. GAME STATE
  // =========================================================================
  const state = {
    screen: 'start', // 'start' | 'match' | 'gameover'
    nickname: StorageService.getNickname(),
    difficulty: StorageService.getDifficulty(),
    activeMatchDifficulty: StorageService.getDifficulty(),
    lastBowlingId: null,
    paused: false,

    // Match statistics
    runs: 0,
    wickets: 0,
    ballsBowled: 0,
    fours: 0,
    sixes: 0,
    dots: 0,
    currentOverHistory: [],
    lastResultId: null,

    // Delivery / Animation state machine:
    // 'ready' -> 'runup' -> 'bowling' -> 'outcome' -> (next ball or gameover)
    phase: 'idle',
    phaseTimerMs: 0,
    delivery: null,       // { line, speedType, progress, durationMs }
    shotPlayed: null,     // { direction, timingLabel, diff, runs, isWicket, reason }
    ballFlight: null,     // { startX, startY, endX, endY, progress, isSix, isWicket }
    fielders: [],         // Active outfielders managed by FieldSystem
    fieldPresetKey: 'balanced',
    isCustomField: false,
    fieldPresetLabel: 'Balanced Field',
    activeFielderName: '',
    autoPausedByFieldModal: false,
    perfectFlashTimerMs: 0,
    lastShotAccuracy: null,
    particles: [],        // Celebration confetti/sparks
    stumpScatter: 0,      // 0..1 animation for flying bails on wicket
    bannerTimerMs: 0,

    lastFrameTime: 0,
    rafId: null,
  };

  // =========================================================================
  // 5B. ADVANCED FIELD PLACEMENT SYSTEM & FIELDING AI
  // =========================================================================
  const FIELD_AI_CONFIG = Object.freeze({
    MIN_SPACING_PX: 34,
    BASE_FIELDER_SPEED_PX_MS: 0.25,
  });

  function getActiveDifficultyConfig() {
    const key = state.screen === 'match' ? state.activeMatchDifficulty : state.difficulty;
    return DIFFICULTY_LEVELS[key] || DIFFICULTY_LEVELS.medium;
  }

  const FieldSystem = {
    setPreset(presetKey) {
      const preset = FIELD_PRESETS[presetKey] || FIELD_PRESETS.balanced;
      const w = dom.canvas.width;
      const h = dom.canvas.height;

      state.fieldPresetKey = FIELD_PRESETS[presetKey] ? presetKey : 'balanced';
      state.isCustomField = false;
      state.fieldPresetLabel = preset.label;
      state.activeFielderName = '';

      state.fielders = preset.positions.map((pos) => ({
        name: pos.name,
        role: pos.role,
        nx: pos.nx,
        ny: pos.ny,
        homeX: pos.nx * w,
        homeY: pos.ny * h,
        x: pos.nx * w,
        y: pos.ny * h,
        targetX: pos.nx * w,
        targetY: pos.ny * h,
        reactionTimerMs: 0,
        isChasing: false,
      }));

      this.syncModalUI();
    },

    applyPresetForOver() {
      if (!state.fielders.length) {
        this.setPreset(state.fieldPresetKey || 'balanced');
      } else {
        this.resetChasers();
      }
    },

    resetChasers() {
      state.activeFielderName = '';
      state.fielders.forEach((f) => {
        f.targetX = f.homeX;
        f.targetY = f.homeY;
        f.reactionTimerMs = 0;
        f.isChasing = false;
      });
    },

    isValidFielderPos(nx, ny, ignoreIndex = -1) {
      const w = dom.canvas.width;
      const h = dom.canvas.height;

      // 1. Must stay inside the stadium boundary ellipse
      const bx = (nx - 0.5) / 0.43;
      const by = (ny - 0.54) / 0.40;
      if (bx * bx + by * by > 1) return false;

      // 2. Cannot stand on the central 22-yard pitch
      if (Math.abs(nx - 0.5) < 0.095 && ny > 0.18 && ny < 0.89) return false;

      // 3. Cannot overlap another fielder
      const px = nx * w;
      const py = ny * h;
      for (let i = 0; i < state.fielders.length; i++) {
        if (i === ignoreIndex) continue;
        const other = state.fielders[i];
        if (Math.hypot(px - other.homeX, py - other.homeY) < FIELD_AI_CONFIG.MIN_SPACING_PX) {
          return false;
        }
      }
      return true;
    },

    moveFielderNormalized(index, rawNx, rawNy) {
      const f = state.fielders[index];
      if (!f) return false;

      // Clamp gently to boundary ellipse if dragged past edge
      let nx = rawNx;
      let ny = rawNy;
      const bx = (nx - 0.5) / 0.43;
      const by = (ny - 0.54) / 0.40;
      const r = Math.hypot(bx, by);
      if (r > 1) {
        nx = 0.5 + (bx / r) * 0.425;
        ny = 0.54 + (by / r) * 0.395;
      }

      if (!this.isValidFielderPos(nx, ny, index)) {
        return false;
      }

      const w = dom.canvas.width;
      const h = dom.canvas.height;
      f.nx = nx;
      f.ny = ny;
      f.homeX = nx * w;
      f.homeY = ny * h;
      f.x = f.homeX;
      f.y = f.homeY;
      f.targetX = f.homeX;
      f.targetY = f.homeY;

      // Automatically classify ring vs deep based on 30-yard circle
      const rx = (nx - 0.5) / 0.25;
      const ry = (ny - 0.54) / 0.26;
      f.role = rx * rx + ry * ry > 1 ? 'deep' : 'ring';

      state.isCustomField = true;
      state.fieldPresetLabel = `Custom (${FIELD_PRESETS[state.fieldPresetKey]?.label || 'Field'})`;
      this.syncModalUI();
      return true;
    },

    syncModalUI() {
      if (document.querySelectorAll) {
        document.querySelectorAll('.preset-btn').forEach((btn) => {
          btn.classList.toggle('active', !state.isCustomField && btn.dataset.preset === state.fieldPresetKey);
        });
      }
      if (dom.fieldModeStatus) {
        const ringCount = state.fielders.filter((f) => f.role === 'ring').length;
        const deepCount = state.fielders.length - ringCount;
        dom.fieldModeStatus.textContent = `Mode: ${state.fieldPresetLabel} (${ringCount} Ring • ${deepCount} Deep)`;
      }
      this.drawDiagram();
    },

    computeShotVector(direction, runs, timingTier) {
      const w = dom.canvas.width;
      const h = dom.canvas.height;
      const startX = w * 0.5;
      const startY = h * 0.77;

      const jitter = timingTier === 'perfect' ? (Math.random() - 0.5) * 0.14 : (Math.random() - 0.5) * 0.24;
      let angle = -Math.PI / 2 + jitter;
      if (direction === 'left') angle = -Math.PI * 0.76 + jitter;
      else if (direction === 'right') angle = -Math.PI * 0.24 + jitter;
      else if (direction === 'down') angle = -Math.PI * 0.5 + (Math.random() - 0.5) * 0.7;

      const distScale = runs === 6 ? 0.48 : runs === 4 ? 0.44 : runs >= 2 ? 0.29 : 0.16;
      const endX = Math.max(36, Math.min(w - 36, startX + Math.cos(angle) * w * distScale));
      const endY = Math.max(28, Math.min(h - 36, startY + Math.sin(angle) * h * distScale * 1.3));
      return { startX, startY, endX, endY };
    },

    pointToSegmentDist(px, py, x1, y1, x2, y2) {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const lenSq = dx * dx + dy * dy;
      if (lenSq === 0) return { dist: Math.hypot(px - x1, py - y1), projX: x1, projY: y1, t: 0 };
      const t = Math.max(0.15, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
      const projX = x1 + t * dx;
      const projY = y1 + t * dy;
      return { dist: Math.hypot(px - projX, py - projY), projX, projY, t };
    },

    resolveFielding(baseResult, direction, timingTier) {
      if (!state.fielders.length) {
        this.setPreset(state.fieldPresetKey || 'balanced');
      }

      if (baseResult.isWicket || direction === 'none') {
        return { ...baseResult, flightOverride: null };
      }

      const vec = baseResult.shotVector || this.computeShotVector(direction, baseResult.runs, timingTier);

      // Sixes sail cleanly over all fielders
      if (baseResult.runs === 6) {
        return { ...baseResult, flightOverride: vec };
      }

      const diffCfg = getActiveDifficultyConfig();
      const reactionMs = diffCfg.reactionDelayMs;
      const catchRadius = diffCfg.catchRadius;
      const stopRadius = diffCfg.stopRadius;
      const fielderSpeed = FIELD_AI_CONFIG.BASE_FIELDER_SPEED_PX_MS * diffCfg.fielderSpeedMult;
      const ballTravelMs = baseResult.runs === 4 ? 520 : 650;

      // Find nearest fielder along the shot path
      let closest = null;
      for (const f of state.fielders) {
        const seg = this.pointToSegmentDist(f.homeX, f.homeY, vec.startX, vec.startY, vec.endX, vec.endY);
        if (!closest || seg.dist < closest.dist) {
          closest = { fielder: f, ...seg };
        }
      }

      if (!closest) {
        return { ...baseResult, flightOverride: vec };
      }

      const reachTimeMs = reactionMs + closest.dist / fielderSpeed;
      const canReachInTime = reachTimeMs <= ballTravelMs * closest.t + 110;

      // 1. Aerial catch attempt on lofted mishits
      if (timingTier === 'mishit' && direction !== 'down' && closest.dist < catchRadius && canReachInTime) {
        closest.fielder.isChasing = true;
        closest.fielder.reactionTimerMs = reactionMs;
        closest.fielder.targetX = closest.projX;
        closest.fielder.targetY = closest.projY;
        state.activeFielderName = closest.fielder.name;
        return {
          runs: 0,
          isWicket: true,
          timingLabel: baseResult.timingLabel,
          reason: `Caught by ${closest.fielder.name}!`,
          flightOverride: { ...vec, endX: closest.projX, endY: closest.projY },
        };
      }

      // 2. Boundary save if a fielder can reach the corridor in time
      // Even a PERFECT grounded 4 can be stopped if a fielder is positioned directly on the line
      const effectiveStopRadius = timingTier === 'perfect' ? stopRadius * 0.72 : stopRadius;
      if (baseResult.runs === 4 && closest.dist < effectiveStopRadius && canReachInTime) {
        const reducedRuns = closest.fielder.role === 'deep' ? 2 : 1;
        closest.fielder.isChasing = true;
        closest.fielder.reactionTimerMs = reactionMs;
        closest.fielder.targetX = closest.projX;
        closest.fielder.targetY = closest.projY;
        state.activeFielderName = closest.fielder.name;
        return {
          ...baseResult,
          runs: reducedRuns,
          isWicket: false,
          reason: `Boundary stopped by ${closest.fielder.name} — ${reducedRuns} run${reducedRuns > 1 ? 's' : ''}`,
          flightOverride: { ...vec, endX: closest.projX, endY: closest.projY },
        };
      }

      // 3. Close-in ring interception on 1-2 run ground shots
      if ((baseResult.runs === 1 || baseResult.runs === 2) && closest.fielder.role === 'ring' && timingTier !== 'perfect' && closest.dist < 42 && canReachInTime) {
        const savedRuns = Math.max(0, baseResult.runs - 1);
        closest.fielder.isChasing = true;
        closest.fielder.reactionTimerMs = reactionMs;
        closest.fielder.targetX = closest.projX;
        closest.fielder.targetY = closest.projY;
        state.activeFielderName = closest.fielder.name;
        return {
          runs: savedRuns,
          isWicket: false,
          timingLabel: baseResult.timingLabel,
          reason: savedRuns === 0
            ? `Sharp stop by ${closest.fielder.name} — dot ball`
            : `Intercepted by ${closest.fielder.name} — 1 run`,
          flightOverride: { ...vec, endX: closest.projX, endY: closest.projY },
        };
      }

      // 4. Ball beats the fielder (or goes into a gap) — fielder still chases realistically
      if (closest.dist < 155) {
        closest.fielder.isChasing = true;
        closest.fielder.reactionTimerMs = reactionMs;
        closest.fielder.targetX = vec.endX;
        closest.fielder.targetY = vec.endY;
        state.activeFielderName = closest.fielder.name;
      }

      return { ...baseResult, flightOverride: vec };
    },

    update(dtMs) {
      const diffCfg = getActiveDifficultyConfig();
      const speed = dtMs * FIELD_AI_CONFIG.BASE_FIELDER_SPEED_PX_MS * diffCfg.fielderSpeedMult;
      for (const f of state.fielders) {
        if (f.reactionTimerMs > 0) {
          f.reactionTimerMs = Math.max(0, f.reactionTimerMs - dtMs);
          continue;
        }
        const dx = f.targetX - f.x;
        const dy = f.targetY - f.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 1.5) {
          const step = Math.min(dist, speed);
          f.x += (dx / dist) * step;
          f.y += (dy / dist) * step;
        }
      }
    },

    draw(ctxRef, w, h) {
      if (state.fieldPresetLabel) {
        ctxRef.fillStyle = 'rgba(11, 22, 18, 0.78)';
        ctxRef.strokeStyle = 'rgba(255, 255, 255, 0.22)';
        ctxRef.lineWidth = 1;
        ctxRef.beginPath();
        ctxRef.roundRect(14, 14, 215, 26, 8);
        ctxRef.fill();
        ctxRef.stroke();
        ctxRef.fillStyle = '#e2e8f0';
        ctxRef.font = '600 11px system-ui, sans-serif';
        ctxRef.textAlign = 'left';
        ctxRef.fillText(`Field: ${state.fieldPresetLabel}`, 24, 31);
      }

      drawFielderSprite(ctxRef, w * 0.5 + 16, h * 0.91, 'WK', false);

      for (const f of state.fielders) {
        drawFielderSprite(ctxRef, f.x, f.y, f.name, f.isChasing);
      }
    },

    drawDiagram(dragIndex = -1) {
      const canvas = dom.fieldDiagramCanvas;
      if (!canvas) return;
      const dctx = canvas.getContext('2d');
      if (!dctx) return;

      const s = canvas.width;
      const cx = s / 2;
      const cy = s / 2;
      dctx.clearRect(0, 0, s, s);

      // Top-down grass
      const grad = dctx.createRadialGradient(cx, cy, 20, cx, cy, cx);
      grad.addColorStop(0, '#1f7a3f');
      grad.addColorStop(1, '#0f4725');
      dctx.fillStyle = grad;
      dctx.fillRect(0, 0, s, s);

      // Boundary circle
      dctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
      dctx.lineWidth = 3;
      dctx.beginPath();
      dctx.arc(cx, cy, 166, 0, Math.PI * 2);
      dctx.stroke();

      // 30-yard ring
      dctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
      dctx.lineWidth = 1.5;
      dctx.setLineDash([6, 6]);
      dctx.beginPath();
      dctx.arc(cx, cy, 96, 0, Math.PI * 2);
      dctx.stroke();
      dctx.setLineDash([]);

      // Central pitch
      dctx.fillStyle = '#d4b483';
      dctx.fillRect(cx - 14, cy - 58, 28, 116);

      // Bowler (top) & Wicketkeeper (bottom)
      drawDiagramDot(dctx, cx + 6, cy - 66, 'Bowl', '#94a3b8');
      drawDiagramDot(dctx, cx, cy + 72, 'WK', '#facc15');

      // 9 Outfielders
      state.fielders.forEach((f, idx) => {
        const dx = cx + (f.nx - 0.5) * 350;
        const dy = cy + (f.ny - 0.54) * 350;
        const color = idx === dragIndex ? '#22c55e' : f.role === 'deep' ? '#38bdf8' : '#3b82f6';
        drawDiagramDot(dctx, dx, dy, f.name, color, idx === dragIndex);
      });
    },
  };

  function drawDiagramDot(dctx, x, y, label, color, active = false) {
    dctx.fillStyle = color;
    dctx.beginPath();
    dctx.arc(x, y, active ? 9 : 7, 0, Math.PI * 2);
    dctx.fill();
    dctx.strokeStyle = '#ffffff';
    dctx.lineWidth = 1.5;
    dctx.stroke();

    dctx.fillStyle = '#f8fafc';
    dctx.font = '600 9px system-ui, sans-serif';
    dctx.textAlign = 'center';
    dctx.fillText(label, x, y - 10);
  }

  function drawFielderSprite(ctxRef, x, y, label, highlight) {
    // Shadow
    ctxRef.fillStyle = 'rgba(0, 0, 0, 0.28)';
    ctxRef.beginPath();
    ctxRef.ellipse(x, y + 7, 7, 3, 0, 0, Math.PI * 2);
    ctxRef.fill();

    // Body / Jersey
    ctxRef.fillStyle = highlight ? '#facc15' : '#1d4ed8';
    ctxRef.beginPath();
    ctxRef.arc(x, y, 6.5, 0, Math.PI * 2);
    ctxRef.fill();
    ctxRef.strokeStyle = '#ffffff';
    ctxRef.lineWidth = 1.5;
    ctxRef.stroke();

    // Subtle position label
    ctxRef.fillStyle = highlight ? '#fef08a' : 'rgba(255, 255, 255, 0.72)';
    ctxRef.font = highlight ? 'bold 10px system-ui, sans-serif' : '9px system-ui, sans-serif';
    ctxRef.textAlign = 'center';
    ctxRef.fillText(label, x, y - 10);
  }

  // =========================================================================
  // 6. SCORING & OUTCOME ENGINE (Fair, Transparent, Deterministic Rules)
  // =========================================================================

  /**
   * Evaluates a batter's shot based on:
   * 1) Timing accuracy relative to TIMING.SWEET_SPOT (+ bowlingType sweetOffset)
   * 2) Suitability of shot direction ('up' | 'down' | 'left' | 'right') vs delivery line & bowlingType
   *
   * Returns { runs: 0..6, isWicket: boolean, timingLabel: string, timingTier: string, reason: string }
   */
  function getTimingTolerances(bowlingType = null) {
    const diffCfg = getActiveDifficultyConfig();
    const btMult = bowlingType?.timingMult || 1;
    return {
      perfect: TIMING.PERFECT_TOLERANCE * diffCfg.timingMult * btMult,
      good: TIMING.GOOD_TOLERANCE * diffCfg.timingMult * btMult,
      mishit: TIMING.MISHIT_TOLERANCE * Math.max(0.85, diffCfg.timingMult),
    };
  }

  function calculateShotAccuracy({
    timingTier,
    absDiff,
    tol,
    isLate,
    isIdealLine,
    isAdjacentLine,
    direction,
    bowlingType,
    gapClearance = 120,
  }) {
    // 1. Base accuracy & power from timing quality
    let baseAcc = 22;
    let shotPower = 0.25;
    if (timingTier === 'perfect') {
      const ratio = 1 - Math.min(1, absDiff / Math.max(0.01, tol.perfect));
      baseAcc = 88 + ratio * 12;
      shotPower = 0.95 + ratio * 0.05;
    } else if (timingTier === 'good') {
      const ratio = 1 - Math.min(1, absDiff / Math.max(0.01, tol.good));
      baseAcc = 66 + ratio * 18;
      shotPower = 0.72 + ratio * 0.14;
    } else if (timingTier === 'mishit') {
      baseAcc = isLate ? 30 : 42;
      shotPower = isLate ? 0.38 : 0.55;
    } else {
      baseAcc = isLate ? 14 : 20;
      shotPower = 0.22;
    }

    // 2. Shot direction vs line & length suitability
    let dirMod = -6;
    if (direction === 'down') dirMod = 4;
    else if (isIdealLine) dirMod = 5;
    else if (isAdjacentLine) dirMod = 0;

    // 3. Ball speed & bowling type difficulty
    const speedMs = bowlingType?.durationMs || 1240;
    const speedMod = speedMs <= 1100 ? -4 : speedMs >= 1550 ? 2 : 0;
    const curveMod = bowlingType?.curveAmount ? -3 : 0;
    const lateMod = isLate && bowlingType?.id === 'yorker' ? -10 : isLate ? -6 : 0;

    // 4. Fielder positions (gap clearance) & Difficulty accuracy modifier
    const gapMod = gapClearance >= 110 ? 5 : gapClearance <= 48 ? -7 : 0;
    const diffAccMod = getActiveDifficultyConfig().accuracyMod || 0;

    // 5. Combine with shotPower weighting
    const raw = baseAcc + dirMod + speedMod + curveMod + lateMod + gapMod + diffAccMod;
    const accuracyPct = Math.round(Math.max(5, Math.min(100, raw)));

    return {
      accuracyPct,
      shotPower: Number(shotPower.toFixed(2)),
    };
  }

  function evaluateShot(direction, ballProgress, line, bowlingType = null) {
    const sweetSpot = TIMING.SWEET_SPOT + (bowlingType?.sweetOffset || 0);
    const diff = ballProgress - sweetSpot;
    const absDiff = Math.abs(diff);
    const isLate = diff > 0;

    const tol = getTimingTolerances(bowlingType);
    // Yorker makes late swings (diff > 0) harder to time cleanly
    const latePenalty = isLate && bowlingType?.lateTimingPenalty ? bowlingType.lateTimingPenalty : 1;

    let timingTier = 'miss';
    let timingLabel = isLate ? 'LATE' : 'EARLY';

    if (absDiff <= tol.perfect * latePenalty) {
      timingTier = 'perfect';
      timingLabel = 'PERFECT';
    } else if (absDiff <= tol.good * latePenalty) {
      timingTier = 'good';
      timingLabel = 'GOOD';
    } else if (absDiff <= tol.mishit) {
      timingTier = 'mishit';
      timingLabel = isLate ? 'LATE' : 'EARLY';
    }

    const isBouncerMatch = bowlingType?.id === 'bouncer' && (direction === 'left' || direction === 'right');
    const isIdealLine =
      (direction === 'up' && line === 'middle') ||
      (direction === 'right' && line === 'off') ||
      (direction === 'left' && line === 'leg') ||
      (isBouncerMatch && line === 'middle');
    const isAdjacentLine =
      (direction === 'up' && (line === 'off' || line === 'leg')) ||
      ((direction === 'right' || direction === 'left') && line === 'middle');

    // Compute single authoritative shot trajectory vector once so accuracy & fielding share exact geometry
    const shotVector = FieldSystem.computeShotVector(
      direction,
      timingTier === 'perfect' ? 4 : timingTier === 'good' ? 2 : 1,
      timingTier
    );
    let gapClearance = 110;
    if (state.fielders && state.fielders.length) {
      gapClearance = state.fielders.reduce((minD, f) => {
        const seg = FieldSystem.pointToSegmentDist(f.homeX, f.homeY, shotVector.startX, shotVector.startY, shotVector.endX, shotVector.endY);
        return Math.min(minD, seg.dist);
      }, 999);
    }

    const { accuracyPct, shotPower } = calculateShotAccuracy({
      timingTier,
      absDiff,
      tol,
      isLate,
      isIdealLine,
      isAdjacentLine,
      direction,
      bowlingType,
      gapClearance,
    });

    const attachMetrics = (res) => ({
      ...res,
      timingLabel,
      timingTier,
      accuracyPct,
      shotPower,
      shotVector: FieldSystem.computeShotVector(direction, res.runs, timingTier),
    });

    // Defensive shot ('down') is low-risk against any line (and safe duck/sway vs Bouncer)
    if (direction === 'down') {
      if (bowlingType?.id === 'bouncer' && (timingTier === 'perfect' || timingTier === 'good')) {
        return attachMetrics({ runs: 0, isWicket: false, reason: 'Ducked safely under the bouncer — dot ball' });
      }
      if (timingTier === 'perfect') {
        return attachMetrics({ runs: 1, isWicket: false, reason: 'Soft hands into the gap — 1 run' });
      }
      if (timingTier === 'good' || timingTier === 'mishit') {
        return attachMetrics({ runs: 0, isWicket: false, reason: 'Solid defensive block — dot ball' });
      }
      if (line === 'middle') {
        return attachMetrics({ runs: 0, isWicket: true, reason: 'Missed straight delivery — Bowled!' });
      }
      return attachMetrics({ runs: 0, isWicket: false, reason: 'Beaten outside stump — dot ball' });
    }

    // Yorker: poorly timed attacking shots risk getting bowled under the bat
    if (bowlingType?.id === 'yorker' && (timingTier === 'mishit' || timingTier === 'miss')) {
      return attachMetrics({ runs: 0, isWicket: true, reason: 'Yorker under the bat — Bowled!' });
    }

    // Bouncer: short-pitched rising ball penalizes grounded straight drives unless timed perfectly
    if (bowlingType?.id === 'bouncer' && direction === 'up' && timingTier !== 'perfect') {
      if (timingTier === 'mishit' || timingTier === 'miss') {
        return attachMetrics({ runs: 0, isWicket: true, reason: 'Top-edged rising bouncer — Caught!' });
      }
      return attachMetrics({ runs: 0, isWicket: false, reason: 'Awkward fend off the bouncer — dot ball' });
    }

    // 1. PERFECT TIMING
    if (timingTier === 'perfect') {
      if (direction === 'up' && isIdealLine) {
        return attachMetrics({ runs: 6, isWicket: false, reason: 'Lofted straight over the bowler — SIX!' });
      }
      if (isIdealLine) {
        return attachMetrics({ runs: 6, isWicket: false, reason: `Cracked ${line}-side shot — SIX!` });
      }
      if (isAdjacentLine) {
        return attachMetrics({ runs: 4, isWicket: false, reason: 'Timed into the gap — FOUR!' });
      }
      return attachMetrics({ runs: 3, isWicket: false, reason: 'Driven hard into the deep — 3 runs' });
    }

    // 2. GOOD TIMING
    if (timingTier === 'good') {
      if (isIdealLine) {
        return attachMetrics({ runs: 4, isWicket: false, reason: `Clean ${direction} stroke — FOUR!` });
      }
      if (isAdjacentLine) {
        return attachMetrics({ runs: 2, isWicket: false, reason: 'Placed for a couple — 2 runs' });
      }
      return attachMetrics({ runs: 1, isWicket: false, reason: 'Off-line push for a single — 1 run' });
    }

    // 3. MISHIT (EARLY OR LATE)
    if (timingTier === 'mishit') {
      const diffCfg = getActiveDifficultyConfig();
      if (direction === 'up') {
        return attachMetrics({ runs: 0, isWicket: true, reason: `${timingLabel} loft — Caught in the deep!` });
      }
      if (!isAdjacentLine || isLate || Math.random() < (diffCfg.mishitExtraWicketChance || 0)) {
        return attachMetrics({ runs: 0, isWicket: true, reason: `${timingLabel} cross-bat edge — Caught!` });
      }
      if (isIdealLine && !isLate) {
        return attachMetrics({ runs: 1, isWicket: false, reason: 'Early thick edge into space — 1 run' });
      }
      return attachMetrics({ runs: 0, isWicket: false, reason: 'Mistimed to fielder — dot ball' });
    }

    // 4. COMPLETE MISS (TOO EARLY / TOO LATE)
    if (line === 'middle') {
      return attachMetrics({ runs: 0, isWicket: true, reason: `${timingLabel} swing vs middle — Bowled!` });
    }
    return attachMetrics({ runs: 0, isWicket: true, reason: `${timingLabel} swipe — Caught behind!` });
  }

  /**
   * Formats legal deliveries into cricket overs notation (e.g., 14 balls -> "2.2")
   */
  function formatOvers(balls) {
    const completedOvers = Math.floor(balls / MATCH_RULES.BALLS_PER_OVER);
    const ballsInOver = balls % MATCH_RULES.BALLS_PER_OVER;
    return `${completedOvers}.${ballsInOver}`;
  }

  function calculateRunRate(runs, balls) {
    if (balls === 0) return '0.00';
    return (runs / (balls / MATCH_RULES.BALLS_PER_OVER)).toFixed(2);
  }

  // =========================================================================
  // 7. MATCH FLOW & DELIVERY LIFECYCLE
  // =========================================================================

  function selectNextDelivery() {
    const diffCfg = getActiveDifficultyConfig();
    const weights = diffCfg.bowlingWeights;

    // Filter out the previous delivery id so the same type never repeats continuously
    const candidates = BOWLING_CONFIG.filter((b) => b.id !== state.lastBowlingId);
    const totalWeight = candidates.reduce((sum, b) => sum + (weights[b.id] || 10), 0);
    let roll = Math.random() * totalWeight;
    let chosen = candidates[0];
    for (const b of candidates) {
      roll -= weights[b.id] || 10;
      if (roll <= 0) {
        chosen = b;
        break;
      }
    }
    state.lastBowlingId = chosen.id;

    // Spin & Swing randomly pick Left (-1) or Right (+1) movement per delivery
    let curveDir = 0;
    let displayName = chosen.name;
    if (chosen.curveMode === 'spin') {
      curveDir = Math.random() < 0.5 ? -1 : 1;
      displayName = curveDir < 0 ? 'Spin (Left Turn)' : 'Spin (Right Turn)';
    } else if (chosen.curveMode === 'swing') {
      curveDir = Math.random() < 0.5 ? -1 : 1;
      displayName = curveDir < 0 ? 'Swing (Inswinger)' : 'Swing (Outswinger)';
    }

    return {
      ...chosen,
      displayName,
      curveDir,
      curveAmount: Math.round(chosen.curveAmount * diffCfg.curveMult),
      durationMs: Math.round(chosen.durationMs * diffCfg.speedMult),
    };
  }

  function startNewInnings() {
    // Lock the selected difficulty for the entire innings
    state.activeMatchDifficulty = DIFFICULTY_LEVELS[state.difficulty] ? state.difficulty : 'medium';
    state.runs = 0;
    state.wickets = 0;
    state.ballsBowled = 0;
    state.fours = 0;
    state.sixes = 0;
    state.dots = 0;
    state.currentOverHistory = [];
    state.lastBowlingId = null;
    state.paused = false;
    state.particles = [];
    state.stumpScatter = 0;
    state.ballFlight = null;
    state.shotPlayed = null;
    state.bannerTimerMs = 0;
    state.perfectFlashTimerMs = 0;
    state.lastShotAccuracy = null;
    updateHudTimingFeedback('READY', null);

    dom.pauseOverlay.classList.add('hidden');
    dom.outcomeBanner.classList.add('hidden');
    dom.pauseBtn.textContent = '⏸ Pause';

    switchScreen('match');
    if (!state.fielders.length) {
      FieldSystem.setPreset(state.fieldPresetKey || 'balanced');
    } else {
      FieldSystem.resetChasers();
    }
    updateScoreboardUI();
    queueNextDelivery(700);
  }

  function queueNextDelivery(delayMs = 950) {
    if (isInningsOver()) {
      finishInnings();
      return;
    }

    // Reset current over chip display when starting a fresh over
    if (state.ballsBowled % MATCH_RULES.BALLS_PER_OVER === 0 && state.currentOverHistory.length === 6) {
      state.currentOverHistory = [];
      renderOverChips();
    }
    FieldSystem.resetChasers();

    const line = DELIVERY_LINES[Math.floor(Math.random() * DELIVERY_LINES.length)];
    const speedType = selectNextDelivery();

    state.phase = 'runup';
    state.phaseTimerMs = delayMs;
    state.shotPlayed = null;
    state.ballFlight = null;
    state.stumpScatter = 0;
    state.delivery = {
      line,
      speedType,
      progress: 0,
      durationMs: speedType.durationMs,
      trail: [],
    };

    const lineLabel = line.charAt(0).toUpperCase() + line.slice(1);
    dom.ballTelemetry.textContent = `${speedType.displayName} • ${lineLabel} Stump`;
    dom.guidanceText.textContent = `${speedType.hint} (${lineLabel} stump). Watch the trajectory and timing bar!`;
  }

  function isInningsOver() {
    return (
      state.wickets >= MATCH_RULES.MAX_WICKETS ||
      state.ballsBowled >= MATCH_RULES.MAX_LEGAL_BALLS
    );
  }

  function handlePlayerShot(direction) {
    if (state.screen !== 'match' || state.paused) return;
    if (state.phase !== 'bowling' || !state.delivery || state.shotPlayed) return;
    if (state.delivery.progress < TIMING.MIN_SWING_PROGRESS) return;

    flashShotButton(direction);
    const baseResult = evaluateShot(direction, state.delivery.progress, state.delivery.line, state.delivery.speedType);
    const fieldedResult = FieldSystem.resolveFielding(baseResult, direction, baseResult.timingTier);
    applyBallOutcome(direction, fieldedResult);
  }

  function handleBallPassedCrease() {
    if (!state.delivery || state.shotPlayed) return;

    // Batter did not swing: middle stump bowls them; off/leg is left alone safely
    const result =
      state.delivery.line === 'middle'
        ? { runs: 0, isWicket: true, timingLabel: 'NO SHOT', reason: 'Left a straight ball — Bowled!' }
        : { runs: 0, isWicket: false, timingLabel: 'LEFT', reason: 'Well left outside stump — dot ball' };

    applyBallOutcome('none', result);
  }

  function applyBallOutcome(direction, result) {
    // Cap runs per delivery strictly at 6; wickets never add runs
    const runsAwarded = result.isWicket
      ? 0
      : Math.min(MATCH_RULES.MAX_RUNS_PER_BALL, Math.max(0, result.runs));

    state.ballsBowled += 1;
    state.runs += runsAwarded;

    if (result.isWicket) {
      state.wickets += 1;
      state.stumpScatter = 0.01;
      state.currentOverHistory.push('W');
      SoundFX.wicket();
    } else {
      if (runsAwarded === 0) state.dots += 1;
      if (runsAwarded === 4) state.fours += 1;
      if (runsAwarded === 6) state.sixes += 1;
      state.currentOverHistory.push(runsAwarded === 0 ? '•' : String(runsAwarded));
      SoundFX.batHit(runsAwarded);
    }

    state.shotPlayed = {
      direction,
      ...result,
      runs: runsAwarded,
    };

    if (result.timingTier === 'perfect') {
      state.perfectFlashTimerMs = 550;
    }
    if (typeof result.accuracyPct === 'number') {
      state.lastShotAccuracy = result.accuracyPct;
    }

    updateHudTimingFeedback(result.timingLabel, result.accuracyPct);

    // Launch visual ball flight + celebration particles for 4 / 6
    setupOutcomeAnimation(direction, runsAwarded, result.isWicket, result.flightOverride || null);
    showOutcomeBanner(result.timingLabel, runsAwarded, result.isWicket, result.reason, result.accuracyPct);

    state.phase = 'outcome';
    state.phaseTimerMs = runsAwarded >= 4 || result.isWicket ? 1650 : 1200;

    updateScoreboardUI();
  }

  function setupOutcomeAnimation(direction, runs, isWicket, flightOverride = null) {
    const w = dom.canvas.width;
    const h = dom.canvas.height;
    const startX = w * 0.5;
    const startY = h * 0.77;

    if (flightOverride) {
      state.ballFlight = {
        ...flightOverride,
        progress: 0,
        isSix: runs === 6,
        isWicket,
      };
      if (runs === 4 || runs === 6) {
        spawnCelebrationParticles(flightOverride.endX, Math.max(40, flightOverride.endY), runs === 6 ? 34 : 20);
      }
      return;
    }

    if (isWicket) {
      state.ballFlight = {
        startX,
        startY,
        endX: w * 0.5,
        endY: h * 0.85,
        progress: 0,
        isSix: false,
        isWicket: true,
      };
      return;
    }

    if (runs === 0 && direction === 'none') {
      state.ballFlight = null;
      return;
    }

    // Target coordinates based on shot direction & run distance
    const distScale = runs === 6 ? 0.48 : runs === 4 ? 0.44 : runs >= 2 ? 0.28 : 0.16;
    let angle = -Math.PI / 2; // straight up
    if (direction === 'left') angle = -Math.PI * 0.78;
    if (direction === 'right') angle = -Math.PI * 0.22;
    if (direction === 'down') angle = -Math.PI * 0.5 + (Math.random() - 0.5) * 0.5;

    const endX = startX + Math.cos(angle) * w * distScale;
    const endY = startY + Math.sin(angle) * h * distScale * 1.3;

    state.ballFlight = {
      startX,
      startY,
      endX,
      endY,
      progress: 0,
      isSix: runs === 6,
      isWicket: false,
    };

    if (runs === 4 || runs === 6) {
      spawnCelebrationParticles(endX, Math.max(40, endY), runs === 6 ? 34 : 20);
    }
  }

  function spawnCelebrationParticles(x, y, count) {
    const colors = ['#facc15', '#22c55e', '#38bdf8', '#f97316', '#ffffff'];
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 1.5 + Math.random() * 4.5;
      state.particles.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 1.5,
        life: 1,
        color: colors[i % colors.length],
        size: 3 + Math.random() * 4,
      });
    }
  }

  function updateHudTimingFeedback(timingLabel, accuracyPct) {
    if (dom.hudTimingBadge) {
      dom.hudTimingBadge.textContent = timingLabel || 'READY';
      dom.hudTimingBadge.className = 'timing-pill';
      if (timingLabel === 'PERFECT') dom.hudTimingBadge.classList.add('perfect');
      else if (timingLabel === 'GOOD') dom.hudTimingBadge.classList.add('good');
      else if (timingLabel === 'EARLY') dom.hudTimingBadge.classList.add('early');
      else if (timingLabel === 'LATE') dom.hudTimingBadge.classList.add('late');
    }
    if (dom.hudAccuracyBadge) {
      dom.hudAccuracyBadge.textContent = typeof accuracyPct === 'number' ? `Acc: ${accuracyPct}%` : 'Acc: —';
    }
    if (dom.hudTimingBox) {
      dom.hudTimingBox.classList.toggle('perfect-flash', timingLabel === 'PERFECT');
    }
  }

  function syncHudTimingMeter() {
    if (!dom.hudTimingNeedle || !dom.hudTimingGood || !dom.hudTimingPerfect) return;
    const bt = state.delivery?.speedType || null;
    const sweetSpot = TIMING.SWEET_SPOT + (bt?.sweetOffset || 0);
    const tol = getTimingTolerances(bt);

    const goodStart = Math.max(0, sweetSpot - tol.good);
    const goodEnd = Math.min(1, sweetSpot + tol.good);
    dom.hudTimingGood.style.left = `${(goodStart * 100).toFixed(2)}%`;
    dom.hudTimingGood.style.width = `${((goodEnd - goodStart) * 100).toFixed(2)}%`;

    const perfStart = Math.max(0, sweetSpot - tol.perfect);
    const perfEnd = Math.min(1, sweetSpot + tol.perfect);
    dom.hudTimingPerfect.style.left = `${(perfStart * 100).toFixed(2)}%`;
    dom.hudTimingPerfect.style.width = `${((perfEnd - perfStart) * 100).toFixed(2)}%`;

    const progress =
      state.delivery && (state.phase === 'bowling' || state.phase === 'outcome')
        ? Math.max(0, Math.min(1, state.delivery.progress))
        : 0;
    dom.hudTimingNeedle.style.left = `${(progress * 100).toFixed(2)}%`;
  }

  function showOutcomeBanner(timingLabel, runs, isWicket, reason, accuracyPct = null) {
    dom.outcomeBanner.className = 'outcome-banner';
    const accTag = typeof accuracyPct === 'number' ? ` • Acc ${accuracyPct}%` : '';
    if (isWicket) {
      dom.outcomeBanner.classList.add('wicket');
      dom.outcomeBanner.textContent = `WICKET! (${timingLabel}${accTag}) ${reason}`;
    } else if (runs >= 4) {
      dom.outcomeBanner.classList.add('boundary');
      dom.outcomeBanner.textContent = `${runs === 6 ? 'SIX!' : 'FOUR!'} ${timingLabel}${accTag} — ${reason}`;
    } else {
      const runText = runs === 0 ? 'DOT BALL' : `${runs} RUN${runs > 1 ? 'S' : ''}`;
      dom.outcomeBanner.textContent = `${runText} (${timingLabel}${accTag}) — ${reason}`;
    }
    state.bannerTimerMs = 1500;
  }

  function finishInnings() {
    state.phase = 'idle';
    SoundFX.inningsOver();

    const reasonText =
      state.wickets >= MATCH_RULES.MAX_WICKETS
        ? 'All 10 wickets lost.'
        : 'All 12 overs (72 legal deliveries) completed.';

    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      nickname: state.nickname,
      runs: state.runs,
      wickets: state.wickets,
      balls: state.ballsBowled,
      overs: formatOvers(state.ballsBowled),
      runRate: calculateRunRate(state.runs, state.ballsBowled),
      date: new Date().toLocaleDateString(),
    };

    state.lastResultId = entry.id;
    const { isNewPB } = StorageService.recordInningsResult(entry);
    const pb = StorageService.getPersonalBest();

    dom.inningsEndReason.textContent = reasonText;
    dom.finalScore.textContent = `${state.runs} / ${state.wickets}`;
    dom.finalOvers.textContent = `in ${formatOvers(state.ballsBowled)} overs`;
    dom.finalRunRate.textContent = entry.runRate;
    dom.finalBoundaries.textContent = `${state.fours} / ${state.sixes}`;
    dom.finalDots.textContent = String(state.dots);
    dom.finalPersonalBest.textContent = pb ? `${pb.runs}/${pb.wickets}` : `${state.runs}`;

    dom.newRecordBadge.classList.toggle('hidden', !isNewPB);
    renderStartPersonalBest();

    // Save completed innings to Cloud Firestore via transaction (only if higher than stored bestScore)
    if (window.CricketCloud) {
      dom.cloudSaveStatus.className = 'cloud-save-status muted';
      dom.cloudSaveStatus.textContent = 'Checking Cloud leaderboard...';
      window.CricketCloud
        .saveCompletedInnings(state.nickname, state.runs)
        .then((res) => {
          dom.cloudSaveStatus.className = res.ok
            ? 'cloud-save-status saved'
            : 'cloud-save-status error';
          dom.cloudSaveStatus.textContent = res.message;
        });
    } else {
      dom.cloudSaveStatus.className = 'cloud-save-status error';
      dom.cloudSaveStatus.textContent = 'Cloud offline — score saved locally only.';
    }

    switchScreen('gameover');
  }

  // =========================================================================
  // 8. UI UPDATES
  // =========================================================================

  function switchScreen(target) {
    state.screen = target;
    dom.startScreen.classList.toggle('active', target === 'start');
    dom.matchScreen.classList.toggle('active', target === 'match');
    dom.gameOverScreen.classList.toggle('active', target === 'gameover');

    const inMatch = target === 'match';
    dom.pauseBtn.classList.toggle('hidden', !inMatch);
    dom.homeBtn.classList.toggle('hidden', target === 'start');
    dom.playerBadge.classList.toggle('hidden', target === 'start' || !state.nickname);
    if (state.nickname) {
      dom.playerBadge.textContent = `🏏 ${state.nickname}`;
    }
  }

  function updateScoreboardUI() {
    dom.scoreRuns.textContent = String(state.runs);
    dom.scoreWickets.textContent = String(state.wickets);
    dom.scoreOvers.textContent = `${formatOvers(state.ballsBowled)} / ${MATCH_RULES.MAX_OVERS}.0 ov`;
    dom.statBallsLeft.textContent = String(MATCH_RULES.MAX_LEGAL_BALLS - state.ballsBowled);
    dom.statWicketsLeft.textContent = String(MATCH_RULES.MAX_WICKETS - state.wickets);
    dom.statRunRate.textContent = calculateRunRate(state.runs, state.ballsBowled);

    const pb = StorageService.getPersonalBest();
    dom.statPersonalBest.textContent = pb ? `${pb.runs}/${pb.wickets}` : '—';

    if (dom.scoreDifficulty) {
      dom.scoreDifficulty.textContent = getActiveDifficultyConfig().label;
    }
    dom.scoreStatus.textContent = state.paused ? 'Paused' : 'Innings in Progress';
    renderOverChips();
  }

  function renderOverChips() {
    dom.overBalls.innerHTML = '';
    for (let i = 0; i < MATCH_RULES.BALLS_PER_OVER; i++) {
      const chip = document.createElement('span');
      chip.className = 'ball-chip';
      const val = state.currentOverHistory[i];
      if (val !== undefined) {
        chip.textContent = val;
        if (val === 'W') chip.classList.add('wicket');
        else if (val === '4' || val === '6') chip.classList.add('boundary');
        else if (val !== '•') chip.classList.add('run');
      } else {
        chip.textContent = '·';
      }
      dom.overBalls.appendChild(chip);
    }
  }

  function renderStartPersonalBest() {
    const pb = StorageService.getPersonalBest();
    if (!pb) {
      dom.startPersonalBest.textContent = 'No innings played yet';
      return;
    }
    dom.startPersonalBest.textContent = `${pb.runs}/${pb.wickets} (${pb.overs} ov) by ${pb.nickname}`;
  }

  function renderCloudState(cloud) {
    const pills = [dom.cloudStatusBadge, dom.startLeaderboardPill, dom.endLeaderboardPill];
    let pillText = 'SYNCING...';
    let pillClass = 'status-pill syncing';

    if (cloud.status === 'cloud') {
      pillText = 'CLOUD';
      pillClass = 'status-pill cloud';
    } else if (cloud.status === 'offline' || cloud.status === 'permission-denied') {
      pillText = 'OFFLINE';
      pillClass = 'status-pill offline';
    }

    pills.forEach((pill) => {
      if (!pill) return;
      pill.textContent = pillText;
      pill.className = pillClass;
    });

    const noteText =
      cloud.status === 'cloud'
        ? 'Top 10 players by best score (Cloud Firestore).'
        : cloud.errorMessage || 'Connecting to Cloud leaderboard...';

    if (dom.startLeaderboardNote) dom.startLeaderboardNote.textContent = noteText;
    if (dom.endLeaderboardNote) dom.endLeaderboardNote.textContent = noteText;

    renderCloudLeaderboard(dom.startLeaderboardList, cloud);
    renderCloudLeaderboard(dom.endLeaderboardList, cloud);
  }

  function renderCloudLeaderboard(listEl, cloud) {
    if (!listEl) return;
    listEl.innerHTML = '';

    if (cloud.status === 'loading') {
      const li = document.createElement('li');
      li.className = 'lb-item';
      li.innerHTML = '<span class="muted">Loading global leaderboard...</span>';
      listEl.appendChild(li);
      return;
    }

    if (cloud.status === 'offline' || cloud.status === 'permission-denied') {
      const li = document.createElement('li');
      li.className = 'lb-item';
      const span = document.createElement('span');
      span.className = 'muted';
      span.textContent = cloud.errorMessage || 'Cloud leaderboard unavailable.';
      li.appendChild(span);
      listEl.appendChild(li);
      return;
    }

    if (!cloud.entries.length) {
      const empty = document.createElement('li');
      empty.className = 'lb-item';
      empty.innerHTML = '<span class="muted">No cloud scores yet. Complete an innings to claim #1!</span>';
      listEl.appendChild(empty);
      return;
    }

    cloud.entries.forEach((item, index) => {
      const li = document.createElement('li');
      li.className = 'lb-item';
      if (cloud.uid && item.uid === cloud.uid) {
        li.classList.add('highlight');
      }

      const rank = document.createElement('span');
      rank.className = 'lb-rank';
      rank.textContent = `#${index + 1}`;

      const name = document.createElement('span');
      name.className = 'lb-name';
      name.textContent = item.playerName;

      const score = document.createElement('span');
      score.className = 'lb-score';
      score.textContent = `${item.bestScore} runs`;

      li.append(rank, name, score);
      listEl.appendChild(li);
    });
  }

  function flashShotButton(direction) {
    const btn = dom.shotButtons[direction];
    if (!btn) return;
    btn.classList.add('active-press');
    setTimeout(() => btn.classList.remove('active-press'), 160);
  }

  function updateMuteUI() {
    const muted = SoundFX.muted;
    dom.muteIcon.textContent = muted ? '🔇' : '🔊';
    dom.muteText.textContent = muted ? 'Muted' : 'Sound On';
  }

  function togglePause() {
    if (state.screen !== 'match') return;
    state.paused = !state.paused;
    dom.pauseOverlay.classList.toggle('hidden', !state.paused);
    dom.pauseBtn.textContent = state.paused ? '▶ Resume' : '⏸ Pause';
    updateScoreboardUI();
  }

  // =========================================================================
  // 9. CANVAS RENDERER (Stadium, Pitch, Bowler, Batter, Timing Bar)
  // =========================================================================

  function updateSimulation(dtMs) {
    if (state.bannerTimerMs > 0) {
      state.bannerTimerMs -= dtMs;
      if (state.bannerTimerMs <= 0) {
        dom.outcomeBanner.classList.add('hidden');
      }
    }

    // Update celebration particles (elapsed-time synchronized)
    const dtScale = dtMs / 16.667;
    for (let i = state.particles.length - 1; i >= 0; i--) {
      const p = state.particles[i];
      p.x += p.vx * dtScale;
      p.y += p.vy * dtScale;
      p.vy += 0.08 * dtScale;
      p.life -= dtMs / 1100;
      if (p.life <= 0) state.particles.splice(i, 1);
    }

    if (state.perfectFlashTimerMs > 0) {
      state.perfectFlashTimerMs = Math.max(0, state.perfectFlashTimerMs - dtMs);
      if (state.perfectFlashTimerMs === 0 && dom.hudTimingBox) {
        dom.hudTimingBox.classList.remove('perfect-flash');
      }
    }

    if (state.paused || state.screen !== 'match') return;

    FieldSystem.update(dtMs);

    if (state.phase === 'runup') {
      state.phaseTimerMs -= dtMs;
      if (state.phaseTimerMs <= 0) {
        state.phase = 'bowling';
        state.delivery.progress = 0;
      }
    } else if (state.phase === 'bowling' && state.delivery) {
      state.delivery.progress += dtMs / state.delivery.durationMs;
      if (state.delivery.progress >= 1) {
        state.delivery.progress = 1;
        handleBallPassedCrease();
      }
    } else if (state.phase === 'outcome') {
      if (state.ballFlight) {
        state.ballFlight.progress = Math.min(1, state.ballFlight.progress + dtMs / 650);
      }
      if (state.stumpScatter > 0 && state.stumpScatter < 1) {
        state.stumpScatter = Math.min(1, state.stumpScatter + dtMs / 450);
      }
      state.phaseTimerMs -= dtMs;
      if (state.phaseTimerMs <= 0) {
        queueNextDelivery(650);
      }
    }
  }

  function renderCanvas() {
    const w = dom.canvas.width;
    const h = dom.canvas.height;
    ctx.clearRect(0, 0, w, h);

    // 1. Outfield grass & mowing rings
    const bgGrad = ctx.createRadialGradient(w * 0.5, h * 0.52, 40, w * 0.5, h * 0.52, w * 0.6);
    bgGrad.addColorStop(0, '#1f7a3f');
    bgGrad.addColorStop(0.65, '#166534');
    bgGrad.addColorStop(1, '#0f4725');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Stadium boundary rope
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.78)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.ellipse(w * 0.5, h * 0.54, w * 0.45, h * 0.42, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Inner 30-yard circle
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 8]);
    ctx.beginPath();
    ctx.ellipse(w * 0.5, h * 0.54, w * 0.25, h * 0.26, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // 2. Central 22-yard pitch (perspective trapezoid)
    const topHalfW = 46;
    const botHalfW = 92;
    const pitchTopY = h * 0.2;
    const pitchBotY = h * 0.88;

    ctx.fillStyle = '#d4b483';
    ctx.beginPath();
    ctx.moveTo(w * 0.5 - topHalfW, pitchTopY);
    ctx.lineTo(w * 0.5 + topHalfW, pitchTopY);
    ctx.lineTo(w * 0.5 + botHalfW, pitchBotY);
    ctx.lineTo(w * 0.5 - botHalfW, pitchBotY);
    ctx.closePath();
    ctx.fill();

    // Crease markings
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.lineWidth = 2;
    // Far bowling crease
    ctx.beginPath();
    ctx.moveTo(w * 0.5 - topHalfW - 8, pitchTopY + 14);
    ctx.lineTo(w * 0.5 + topHalfW + 8, pitchTopY + 14);
    ctx.stroke();
    // Near batting crease
    ctx.beginPath();
    ctx.moveTo(w * 0.5 - botHalfW - 14, pitchBotY - 36);
    ctx.lineTo(w * 0.5 + botHalfW + 14, pitchBotY - 36);
    ctx.stroke();

    // Far stumps
    drawStumps(w * 0.5, pitchTopY + 8, 0.65, 0);

    // Near stumps (with scatter animation on wicket)
    drawStumps(w * 0.5, pitchBotY - 12, 1.0, state.stumpScatter);

    // 3. Active fielders & fielding preset badge
    FieldSystem.draw(ctx, w, h);

    // 4. Bowler silhouette at far end
    drawBowler(w * 0.5, pitchTopY - 10);

    // 5. Batter at near crease
    const swingDir = state.shotPlayed ? state.shotPlayed.direction : null;
    drawBatter(w * 0.5 - 26, pitchBotY - 40, swingDir);

    // 6. Incoming ball + line indicator + timing sweet-spot ring
    if (state.phase === 'bowling' && state.delivery) {
      drawIncomingBall(w, pitchTopY, pitchBotY, state.delivery);
    } else if (state.phase === 'outcome' && state.ballFlight) {
      drawBallFlight(state.ballFlight);
    }

    // 7. Visible Timing Window Bar & HUD sync
    drawTimingMeter(w, h);
    syncHudTimingMeter();

    // Perfect timing contact flash ring at crease
    if (state.perfectFlashTimerMs > 0) {
      const alpha = state.perfectFlashTimerMs / 550;
      const ringRadius = 18 + (1 - alpha) * 26;
      ctx.save();
      ctx.strokeStyle = `rgba(34, 197, 94, ${alpha.toFixed(2)})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(w * 0.5, h * 0.77, ringRadius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // 8. Boundary celebration particles
    for (const p of state.particles) {
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  function drawStumps(cx, y, scale, scatter) {
    const gap = 8 * scale;
    const stumpH = 28 * scale;
    ctx.strokeStyle = '#fef3c7';
    ctx.lineWidth = 3 * scale;

    for (let i = -1; i <= 1; i++) {
      const tilt = scatter * i * 0.55;
      const sx = cx + i * gap + scatter * i * 16;
      const sy = y - scatter * 8;
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(tilt);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, -stumpH);
      ctx.stroke();
      ctx.restore();
    }

    // Bails
    if (scatter < 0.1) {
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 2.5 * scale;
      ctx.beginPath();
      ctx.moveTo(cx - gap, y - stumpH);
      ctx.lineTo(cx + gap, y - stumpH);
      ctx.stroke();
    }
  }

  function drawBowler(cx, y) {
    const runOffset = state.phase === 'runup' ? (1 - state.phaseTimerMs / 950) * 14 : 14;
    const by = y + runOffset;
    ctx.fillStyle = '#e2e8f0';
    ctx.beginPath();
    ctx.arc(cx + 12, by - 16, 6, 0, Math.PI * 2); // head
    ctx.fill();
    ctx.fillStyle = '#2563eb';
    ctx.fillRect(cx + 7, by - 10, 10, 14); // jersey
  }

  function drawBatter(cx, y, swingDir) {
    // Pads & body
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(cx - 5, y - 10, 10, 20);
    ctx.fillStyle = '#16a34a';
    ctx.fillRect(cx - 7, y - 26, 14, 17);
    // Helmet
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.arc(cx, y - 33, 7, 0, Math.PI * 2);
    ctx.fill();

    // Bat angle based on shot direction
    let batAngle = 0.25;
    if (swingDir === 'up') batAngle = -1.1;
    else if (swingDir === 'left') batAngle = -2.1;
    else if (swingDir === 'right') batAngle = 1.25;
    else if (swingDir === 'down') batAngle = 0.05;

    ctx.save();
    ctx.translate(cx + 6, y - 14);
    ctx.rotate(batAngle);
    ctx.fillStyle = '#d97706';
    ctx.fillRect(-3, 0, 6, 26); // bat blade
    ctx.fillStyle = '#1f2937';
    ctx.fillRect(-2, -8, 4, 8); // handle
    ctx.restore();
  }

  function getLineOffsetX(line, progress, bowlingType = null) {
    const maxSpread = 16 + progress * 20;
    let base = 0;
    if (line === 'off') base = maxSpread;
    else if (line === 'leg') base = -maxSpread;

    if (!bowlingType || !bowlingType.curveAmount) return base;

    const bounceAt = bowlingType.bounceAt || 0.55;
    let curveFactor = 0;
    if (bowlingType.curveMode === 'spin') {
      // Spin turns sharply only after pitching
      curveFactor = progress > bounceAt ? (progress - bounceAt) / (1 - bounceAt) : 0;
    } else if (bowlingType.curveMode === 'swing') {
      // Swing curves smoothly through the air
      curveFactor = Math.sin(progress * Math.PI * 0.9);
    }
    return base + (bowlingType.curveDir || 0) * bowlingType.curveAmount * curveFactor;
  }

  function getBallVerticalLift(progress, bowlingType = null) {
    const bounceAt = bowlingType?.bounceAt || 0.56;
    const maxLift = bowlingType?.bounceLift || 10;
    if (progress <= bounceAt) {
      // Descending toward the pitch before bounce
      const t = progress / bounceAt;
      return Math.sin(t * Math.PI) * (maxLift * 0.45);
    }
    // Rising after pitching (Bouncer rises steeply, Yorker stays low)
    const afterT = (progress - bounceAt) / (1 - bounceAt);
    return Math.sin(afterT * Math.PI * 0.85) * maxLift;
  }

  function drawIncomingBall(w, pitchTopY, pitchBotY, delivery) {
    const p = delivery.progress;
    const bt = delivery.speedType;
    const startY = pitchTopY + 12;
    const endY = pitchBotY - 20;
    const ballY = startY + (endY - startY) * p;
    const ballX = w * 0.5 + getLineOffsetX(delivery.line, p, bt);
    const arcLift = getBallVerticalLift(p, bt);

    // Record trail point for distinct visual trajectory
    if (delivery.trail) {
      const last = delivery.trail[delivery.trail.length - 1];
      if (!last || Math.hypot(ballX - last.x, (ballY - arcLift) - last.y) > 4) {
        delivery.trail.push({ x: ballX, y: ballY - arcLift });
        if (delivery.trail.length > 14) delivery.trail.shift();
      }
      if (delivery.trail.length > 1) {
        ctx.save();
        ctx.strokeStyle = bt.color || '#fecaca';
        ctx.lineWidth = 2;
        ctx.globalAlpha = 0.45;
        ctx.beginPath();
        ctx.moveTo(delivery.trail[0].x, delivery.trail[0].y);
        for (let i = 1; i < delivery.trail.length; i++) {
          ctx.lineTo(delivery.trail[i].x, delivery.trail[i].y);
        }
        ctx.stroke();
        ctx.restore();
      }
    }

    // Show pitch bounce mark once ball pitches
    const bounceAt = bt.bounceAt || 0.56;
    if (p >= bounceAt) {
      const bx = w * 0.5 + getLineOffsetX(delivery.line, bounceAt, bt);
      const by = startY + (endY - startY) * bounceAt;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.35)';
      ctx.beginPath();
      ctx.ellipse(bx, by, 5, 2.5, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    const sweetSpot = TIMING.SWEET_SPOT + (bt.sweetOffset || 0);
    const sweetY = startY + (endY - startY) * sweetSpot;
    const sweetX = w * 0.5 + getLineOffsetX(delivery.line, sweetSpot, bt);
    const tol = getTimingTolerances(bt);
    const inSweet = Math.abs(p - sweetSpot) <= tol.perfect;

    ctx.strokeStyle = inSweet ? '#22c55e' : 'rgba(250, 204, 21, 0.55)';
    ctx.lineWidth = inSweet ? 3 : 2;
    ctx.beginPath();
    ctx.arc(sweetX, sweetY, 15, 0, Math.PI * 2);
    ctx.stroke();

    // Bounce arc shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.beginPath();
    ctx.ellipse(ballX, ballY + 4, 6, 3, 0, 0, Math.PI * 2);
    ctx.fill();

    // Cricket ball (tinted ring for bowling type readability)
    const radius = 5 + p * 4;
    ctx.fillStyle = '#dc2626';
    ctx.beginPath();
    ctx.arc(ballX, ballY - arcLift, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = bt.color || '#fecaca';
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }

  function drawBallFlight(flight) {
    const t = flight.progress;
    const x = flight.startX + (flight.endX - flight.startX) * t;
    const y = flight.startY + (flight.endY - flight.startY) * t;
    const loft = flight.isSix ? Math.sin(t * Math.PI) * 70 : Math.sin(t * Math.PI) * 18;

    ctx.fillStyle = 'rgba(0, 0, 0, 0.25)';
    ctx.beginPath();
    ctx.ellipse(x, y + 4, 6, 3, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#dc2626';
    ctx.beginPath();
    ctx.arc(x, y - loft, 7, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawTimingMeter(w, h) {
    const barW = 280;
    const barH = 16;
    const barX = (w - barW) / 2;
    const barY = h - 28;

    // Background track
    ctx.fillStyle = 'rgba(11, 22, 18, 0.85)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(barX, barY, barW, barH, 8);
    ctx.fill();
    ctx.stroke();

    // Good zone (yellow) & Perfect zone (green) scaled by difficulty + delivery type
    const bt = state.delivery?.speedType || null;
    const sweetSpot = TIMING.SWEET_SPOT + (bt?.sweetOffset || 0);
    const tol = getTimingTolerances(bt);

    const goodStart = Math.max(0, sweetSpot - tol.good);
    const goodEnd = Math.min(1, sweetSpot + tol.good);
    ctx.fillStyle = 'rgba(250, 204, 21, 0.45)';
    ctx.fillRect(barX + goodStart * barW, barY + 2, (goodEnd - goodStart) * barW, barH - 4);

    const perfStart = Math.max(0, sweetSpot - tol.perfect);
    const perfEnd = Math.min(1, sweetSpot + tol.perfect);
    ctx.fillStyle = '#22c55e';
    ctx.fillRect(barX + perfStart * barW, barY + 2, (perfEnd - perfStart) * barW, barH - 4);

    // Moving marker during bowling
    if (state.delivery && (state.phase === 'bowling' || state.phase === 'outcome')) {
      const mx = barX + Math.min(1, state.delivery.progress) * barW;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(mx - 2.5, barY - 3, 5, barH + 6);
    }

    ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('TIMING WINDOW', w / 2, barY - 6);
  }

  function gameLoop(timestamp) {
    if (!state.lastFrameTime) state.lastFrameTime = timestamp;
    const dt = Math.min(50, timestamp - state.lastFrameTime);
    state.lastFrameTime = timestamp;

    updateSimulation(dt);
    renderCanvas();

    state.rafId = requestAnimationFrame(gameLoop);
  }

  // =========================================================================
  // 10. EVENT LISTENERS (Keyboard, Mouse, Touch, Forms)
  // =========================================================================

  dom.startForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const cleaned = dom.nicknameInput.value.trim();
    if (cleaned.length < 1 || cleaned.length > 20) {
      dom.nicknameError.textContent = 'Please enter a nickname (1 to 20 characters).';
      dom.nicknameInput.focus();
      return;
    }
    dom.nicknameError.textContent = '';
    state.nickname = cleaned;
    StorageService.saveNickname(cleaned);
    startNewInnings();
  });

  // Directional shot buttons (mouse & touch)
  Object.entries(dom.shotButtons).forEach(([dir, btn]) => {
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      handlePlayerShot(dir);
    });
  });

  // Canvas click/tap maps to shot direction relative to the pitch
  dom.canvas.addEventListener('pointerdown', (e) => {
    if (state.screen !== 'match' || state.paused) return;
    const rect = dom.canvas.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    const relY = (e.clientY - rect.top) / rect.height;

    let dir = 'up';
    if (relY > 0.78) dir = 'down';
    else if (relY < 0.42) dir = 'up';
    else if (relX < 0.48) dir = 'left';
    else dir = 'right';

    handlePlayerShot(dir);
  });

  // Keyboard controls
  window.addEventListener('keydown', (e) => {
    if (e.key === 'm' || e.key === 'M') {
      if (document.activeElement !== dom.nicknameInput) {
        SoundFX.muted = !SoundFX.muted;
        StorageService.setMuted(SoundFX.muted);
        updateMuteUI();
      }
      return;
    }

    if ((e.key === 'f' || e.key === 'F') && document.activeElement !== dom.nicknameInput) {
      e.preventDefault();
      if (dom.fieldModal && !dom.fieldModal.classList.contains('hidden')) {
        closeFieldModal();
      } else {
        openFieldModal();
      }
      return;
    }

    if ((e.key === 'p' || e.key === 'P' || e.key === 'Escape') && state.screen === 'match') {
      if (dom.fieldModal && !dom.fieldModal.classList.contains('hidden')) {
        closeFieldModal();
        return;
      }
      e.preventDefault();
      togglePause();
      return;
    }

    if (state.screen !== 'match' || state.paused) return;

    const keyMap = {
      ArrowUp: 'up',
      ArrowDown: 'down',
      ArrowLeft: 'left',
      ArrowRight: 'right',
    };

    const dir = keyMap[e.key];
    if (dir) {
      e.preventDefault();
      handlePlayerShot(dir);
    }
  });

  function openFieldModal() {
    if (!dom.fieldModal) return;
    if (!state.fielders.length) {
      FieldSystem.setPreset(state.fieldPresetKey || 'balanced');
    }
    if (state.screen === 'match' && !state.paused) {
      state.paused = true;
      state.autoPausedByFieldModal = true;
      updateScoreboardUI();
    } else {
      state.autoPausedByFieldModal = false;
    }
    FieldSystem.syncModalUI();
    dom.fieldModal.classList.remove('hidden');
  }

  function closeFieldModal() {
    if (!dom.fieldModal) return;
    dom.fieldModal.classList.add('hidden');
    if (state.autoPausedByFieldModal && state.screen === 'match') {
      state.paused = false;
      state.autoPausedByFieldModal = false;
      updateScoreboardUI();
    }
  }

  if (dom.fieldBtn) dom.fieldBtn.addEventListener('click', openFieldModal);
  if (dom.closeFieldModalBtn) dom.closeFieldModalBtn.addEventListener('click', closeFieldModal);
  if (dom.fieldModal) {
    dom.fieldModal.addEventListener('click', (e) => {
      if (e.target === dom.fieldModal) closeFieldModal();
    });
  }

  if (document.querySelectorAll) {
    document.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.preset;
        if (FIELD_PRESETS[key]) {
          FieldSystem.setPreset(key);
        }
      });
    });
  }

  // Drag-and-drop fielder repositioning on top-down diagram
  let draggingFielderIdx = -1;
  if (dom.fieldDiagramCanvas) {
    const getDiagramCoords = (e) => {
      const rect = dom.fieldDiagramCanvas.getBoundingClientRect();
      const scaleX = dom.fieldDiagramCanvas.width / rect.width;
      const scaleY = dom.fieldDiagramCanvas.height / rect.height;
      return {
        dx: (e.clientX - rect.left) * scaleX,
        dy: (e.clientY - rect.top) * scaleY,
      };
    };

    dom.fieldDiagramCanvas.addEventListener('pointerdown', (e) => {
      const { dx, dy } = getDiagramCoords(e);
      const cx = dom.fieldDiagramCanvas.width / 2;
      const cy = dom.fieldDiagramCanvas.height / 2;

      let hit = -1;
      let bestDist = 20;
      state.fielders.forEach((f, idx) => {
        const fx = cx + (f.nx - 0.5) * 350;
        const fy = cy + (f.ny - 0.54) * 350;
        const d = Math.hypot(dx - fx, dy - fy);
        if (d < bestDist) {
          bestDist = d;
          hit = idx;
        }
      });

      if (hit !== -1) {
        draggingFielderIdx = hit;
        dom.fieldDiagramCanvas.setPointerCapture?.(e.pointerId);
        FieldSystem.drawDiagram(hit);
      }
    });

    dom.fieldDiagramCanvas.addEventListener('pointermove', (e) => {
      if (draggingFielderIdx === -1) return;
      const { dx, dy } = getDiagramCoords(e);
      const cx = dom.fieldDiagramCanvas.width / 2;
      const cy = dom.fieldDiagramCanvas.height / 2;
      const nx = 0.5 + (dx - cx) / 350;
      const ny = 0.54 + (dy - cy) / 350;
      FieldSystem.moveFielderNormalized(draggingFielderIdx, nx, ny);
      FieldSystem.drawDiagram(draggingFielderIdx);
    });

    const endDrag = () => {
      if (draggingFielderIdx !== -1) {
        draggingFielderIdx = -1;
        FieldSystem.drawDiagram(-1);
      }
    };
    dom.fieldDiagramCanvas.addEventListener('pointerup', endDrag);
    dom.fieldDiagramCanvas.addEventListener('pointercancel', endDrag);
  }

  dom.muteBtn.addEventListener('click', () => {
    SoundFX.muted = !SoundFX.muted;
    StorageService.setMuted(SoundFX.muted);
    updateMuteUI();
  });

  dom.pauseBtn.addEventListener('click', togglePause);
  dom.resumeBtn.addEventListener('click', togglePause);
  dom.restartMatchBtn.addEventListener('click', startNewInnings);

  dom.homeBtn.addEventListener('click', () => {
    state.paused = false;
    state.phase = 'idle';
    renderStartPersonalBest();
    switchScreen('start');
  });

  dom.playAgainBtn.addEventListener('click', startNewInnings);
  dom.changePlayerBtn.addEventListener('click', () => {
    renderStartPersonalBest();
    switchScreen('start');
  });

  // Difficulty selector buttons
  function syncDifficultyButtons() {
    if (document.querySelectorAll) {
      document.querySelectorAll('.diff-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.diff === state.difficulty);
      });
    }
    if (dom.difficultyDesc) {
      const cfg = DIFFICULTY_LEVELS[state.difficulty] || DIFFICULTY_LEVELS.medium;
      dom.difficultyDesc.textContent = cfg.description;
    }
  }

  if (document.querySelectorAll) {
    document.querySelectorAll('.diff-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = btn.dataset.diff;
        if (DIFFICULTY_LEVELS[chosen]) {
          state.difficulty = chosen;
          StorageService.saveDifficulty(chosen);
          syncDifficultyButtons();
        }
      });
    });
  }

  // =========================================================================
  // 11. INITIALIZATION
  // =========================================================================
  function bindCloud() {
    if (window.CricketCloud) {
      window.CricketCloud.subscribe(renderCloudState);
    }
  }

  function init() {
    if (state.nickname) {
      dom.nicknameInput.value = state.nickname;
    }
    syncDifficultyButtons();
    updateMuteUI();
    renderStartPersonalBest();
    if (window.CricketCloud) {
      bindCloud();
    } else {
      window.addEventListener('cricket-cloud-ready', bindCloud, { once: true });
      renderCloudState({
        status: 'loading',
        uid: null,
        entries: [],
        errorMessage: '',
      });
    }
    switchScreen('start');
    state.rafId = requestAnimationFrame(gameLoop);
  }

  init();
})();
