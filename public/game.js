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

  const DELIVERY_LINES = ['off', 'middle', 'leg'];
  const DELIVERY_TYPES = [
    { name: 'Fast', durationMs: 1150, color: '#f8fafc' },
    { name: 'Medium', durationMs: 1380, color: '#fef08a' },
    { name: 'Spin', durationMs: 1620, color: '#bae6fd' },
  ];

  // =========================================================================
  // 2. LOCAL STORAGE SERVICE (Firebase Auth / Firestore Hook Point)
  // =========================================================================
  const STORAGE_KEYS = Object.freeze({
    NICKNAME: 'cc_local_nickname_v1',
    PERSONAL_BEST: 'cc_local_personal_best_v1',
    LEADERBOARD: 'cc_local_leaderboard_v1',
    MUTED: 'cc_local_muted_v1',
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
        this.ctx.resume().catch(() => {});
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
    muteBtn: document.getElementById('muteBtn'),
    muteIcon: document.getElementById('muteIcon'),
    muteText: document.getElementById('muteText'),
    pauseBtn: document.getElementById('pauseBtn'),
    homeBtn: document.getElementById('homeBtn'),

    startForm: document.getElementById('startForm'),
    nicknameInput: document.getElementById('nicknameInput'),
    nicknameError: document.getElementById('nicknameError'),
    startPersonalBest: document.getElementById('startPersonalBest'),
    startLeaderboardList: document.getElementById('startLeaderboardList'),

    scoreRuns: document.getElementById('scoreRuns'),
    scoreWickets: document.getElementById('scoreWickets'),
    scoreOvers: document.getElementById('scoreOvers'),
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
    finalRunRate: document.getElementById('finalRunRate'),
    finalBoundaries: document.getElementById('finalBoundaries'),
    finalDots: document.getElementById('finalDots'),
    finalPersonalBest: document.getElementById('finalPersonalBest'),
    endLeaderboardList: document.getElementById('endLeaderboardList'),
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
    particles: [],        // Celebration confetti/sparks
    stumpScatter: 0,      // 0..1 animation for flying bails on wicket
    bannerTimerMs: 0,

    lastFrameTime: 0,
    rafId: null,
  };

  // =========================================================================
  // 6. SCORING & OUTCOME ENGINE (Fair, Transparent, Deterministic Rules)
  // =========================================================================

  /**
   * Evaluates a batter's shot based on:
   * 1) Timing accuracy relative to TIMING.SWEET_SPOT
   * 2) Suitability of shot direction ('up' | 'down' | 'left' | 'right') vs delivery line ('off' | 'middle' | 'leg')
   *
   * Returns { runs: 0..6, isWicket: boolean, timingLabel: string, reason: string }
   */
  function evaluateShot(direction, ballProgress, line) {
    const diff = ballProgress - TIMING.SWEET_SPOT;
    const absDiff = Math.abs(diff);

    let timingTier = 'miss';
    let timingLabel = diff < 0 ? 'TOO EARLY' : 'TOO LATE';

    if (absDiff <= TIMING.PERFECT_TOLERANCE) {
      timingTier = 'perfect';
      timingLabel = 'PERFECT';
    } else if (absDiff <= TIMING.GOOD_TOLERANCE) {
      timingTier = 'good';
      timingLabel = diff < 0 ? 'GOOD (EARLY)' : 'GOOD (LATE)';
    } else if (absDiff <= TIMING.MISHIT_TOLERANCE) {
      timingTier = 'mishit';
      timingLabel = diff < 0 ? 'EARLY' : 'LATE';
    }

    // Defensive shot ('down') is low-risk against any line
    if (direction === 'down') {
      if (timingTier === 'perfect') {
        return { runs: 1, isWicket: false, timingLabel, reason: 'Soft hands into the gap — 1 run' };
      }
      if (timingTier === 'good' || timingTier === 'mishit') {
        return { runs: 0, isWicket: false, timingLabel, reason: 'Solid defensive block — dot ball' };
      }
      // Very badly mistimed defence on middle stump risks LBW/Bowled
      if (line === 'middle') {
        return { runs: 0, isWicket: true, timingLabel, reason: 'Missed straight delivery — Bowled!' };
      }
      return { runs: 0, isWicket: false, timingLabel, reason: 'Beaten outside stump — dot ball' };
    }

    // Check direction suitability against bowler's line
    const isIdealLine =
      (direction === 'up' && line === 'middle') ||
      (direction === 'right' && line === 'off') ||
      (direction === 'left' && line === 'leg');

    const isAdjacentLine =
      (direction === 'up' && (line === 'off' || line === 'leg')) ||
      ((direction === 'right' || direction === 'left') && line === 'middle');

    // 1. PERFECT TIMING
    if (timingTier === 'perfect') {
      if (direction === 'up' && isIdealLine) {
        return { runs: 6, isWicket: false, timingLabel, reason: 'Lofted straight over the bowler — SIX!' };
      }
      if (isIdealLine) {
        return { runs: 6, isWicket: false, timingLabel, reason: `Cracked ${line}-side shot — SIX!` };
      }
      if (isAdjacentLine) {
        return { runs: 4, isWicket: false, timingLabel, reason: 'Timed into the gap — FOUR!' };
      }
      // Wrong side (e.g. pulling an off-stump ball to leg) with perfect timing still beats the inner ring
      return { runs: 3, isWicket: false, timingLabel, reason: 'Driven hard into the deep — 3 runs' };
    }

    // 2. GOOD TIMING
    if (timingTier === 'good') {
      if (isIdealLine) {
        return { runs: 4, isWicket: false, timingLabel, reason: `Clean ${direction} stroke — FOUR!` };
      }
      if (isAdjacentLine) {
        return { runs: 2, isWicket: false, timingLabel, reason: 'Placed for a couple — 2 runs' };
      }
      return { runs: 1, isWicket: false, timingLabel, reason: 'Off-line push for a single — 1 run' };
    }

    // 3. MISHIT (EARLY OR LATE)
    if (timingTier === 'mishit') {
      if (direction === 'up') {
        // Lofting without timing is risky: caught in the deep
        return { runs: 0, isWicket: true, timingLabel, reason: `${timingLabel} loft — Caught in the deep!` };
      }
      if (isIdealLine) {
        return { runs: 1, isWicket: false, timingLabel, reason: 'Inside/thick edge into space — 1 run' };
      }
      if (!isAdjacentLine) {
        return { runs: 0, isWicket: true, timingLabel, reason: `${timingLabel} cross-bat edge — Caught!` };
      }
      return { runs: 0, isWicket: false, timingLabel, reason: 'Mistimed to fielder — dot ball' };
    }

    // 4. COMPLETE MISS (TOO EARLY / TOO LATE)
    if (line === 'middle') {
      return { runs: 0, isWicket: true, timingLabel, reason: `${timingLabel} swing vs middle — Bowled!` };
    }
    return { runs: 0, isWicket: true, timingLabel, reason: `${timingLabel} swipe — Caught behind!` };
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

  function startNewInnings() {
    state.runs = 0;
    state.wickets = 0;
    state.ballsBowled = 0;
    state.fours = 0;
    state.sixes = 0;
    state.dots = 0;
    state.currentOverHistory = [];
    state.paused = false;
    state.particles = [];
    state.stumpScatter = 0;
    state.ballFlight = null;
    state.shotPlayed = null;
    state.bannerTimerMs = 0;

    dom.pauseOverlay.classList.add('hidden');
    dom.outcomeBanner.classList.add('hidden');
    dom.pauseBtn.textContent = '⏸ Pause';

    switchScreen('match');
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

    const line = DELIVERY_LINES[Math.floor(Math.random() * DELIVERY_LINES.length)];
    const speedType = DELIVERY_TYPES[Math.floor(Math.random() * DELIVERY_TYPES.length)];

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
    };

    const lineLabel = line.charAt(0).toUpperCase() + line.slice(1);
    dom.ballTelemetry.textContent = `${speedType.name} • ${lineLabel} Stump`;
    dom.guidanceText.textContent = `Incoming ${speedType.name.toLowerCase()} ball on ${lineLabel} stump! Time your shot in the green zone.`;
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
    const result = evaluateShot(direction, state.delivery.progress, state.delivery.line);
    applyBallOutcome(direction, result);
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

    // Launch visual ball flight + celebration particles for 4 / 6
    setupOutcomeAnimation(direction, runsAwarded, result.isWicket);
    showOutcomeBanner(result.timingLabel, runsAwarded, result.isWicket, result.reason);

    state.phase = 'outcome';
    state.phaseTimerMs = runsAwarded >= 4 || result.isWicket ? 1650 : 1200;

    updateScoreboardUI();
  }

  function setupOutcomeAnimation(direction, runs, isWicket) {
    const w = dom.canvas.width;
    const h = dom.canvas.height;
    const startX = w * 0.5;
    const startY = h * 0.77;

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

  function showOutcomeBanner(timingLabel, runs, isWicket, reason) {
    dom.outcomeBanner.className = 'outcome-banner';
    if (isWicket) {
      dom.outcomeBanner.classList.add('wicket');
      dom.outcomeBanner.textContent = `WICKET! ${reason}`;
    } else if (runs >= 4) {
      dom.outcomeBanner.classList.add('boundary');
      dom.outcomeBanner.textContent = `${runs === 6 ? 'SIX!' : 'FOUR!'} ${timingLabel} — ${reason}`;
    } else {
      const runText = runs === 0 ? 'DOT BALL' : `${runs} RUN${runs > 1 ? 'S' : ''}`;
      dom.outcomeBanner.textContent = `${runText} (${timingLabel}) — ${reason}`;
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
    const { isNewPB, leaderboard } = StorageService.recordInningsResult(entry);
    const pb = StorageService.getPersonalBest();

    dom.inningsEndReason.textContent = reasonText;
    dom.finalScore.textContent = `${state.runs} / ${state.wickets}`;
    dom.finalOvers.textContent = `in ${formatOvers(state.ballsBowled)} overs`;
    dom.finalRunRate.textContent = entry.runRate;
    dom.finalBoundaries.textContent = `${state.fours} / ${state.sixes}`;
    dom.finalDots.textContent = String(state.dots);
    dom.finalPersonalBest.textContent = pb ? `${pb.runs}/${pb.wickets}` : `${state.runs}`;

    dom.newRecordBadge.classList.toggle('hidden', !isNewPB);
    renderLeaderboard(dom.endLeaderboardList, leaderboard, state.lastResultId);
    renderStartPersonalBest();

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

  function renderLeaderboard(listEl, entries, highlightId = null) {
    listEl.innerHTML = '';
    if (!entries.length) {
      const empty = document.createElement('li');
      empty.className = 'lb-item';
      empty.innerHTML = '<span class="muted">No innings recorded yet. Play a match to set the first score!</span>';
      listEl.appendChild(empty);
      return;
    }

    entries.forEach((item, index) => {
      const li = document.createElement('li');
      li.className = 'lb-item';
      if (highlightId && item.id === highlightId) {
        li.classList.add('highlight');
      }

      const rank = document.createElement('span');
      rank.className = 'lb-rank';
      rank.textContent = `#${index + 1}`;

      const name = document.createElement('span');
      name.className = 'lb-name';
      name.textContent = item.nickname;

      const meta = document.createElement('span');
      meta.className = 'lb-meta';
      meta.textContent = `${item.overs} ov`;

      const score = document.createElement('span');
      score.className = 'lb-score';
      score.textContent = `${item.runs}/${item.wickets}`;

      li.append(rank, name, meta, score);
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

    // Update celebration particles
    for (let i = state.particles.length - 1; i >= 0; i--) {
      const p = state.particles[i];
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.08;
      p.life -= dtMs / 1100;
      if (p.life <= 0) state.particles.splice(i, 1);
    }

    if (state.paused || state.screen !== 'match') return;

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

    // 3. Bowler silhouette at far end
    drawBowler(w * 0.5, pitchTopY - 10);

    // 4. Batter at near crease
    const swingDir = state.shotPlayed ? state.shotPlayed.direction : null;
    drawBatter(w * 0.5 - 26, pitchBotY - 40, swingDir);

    // 5. Incoming ball + line indicator + timing sweet-spot ring
    if (state.phase === 'bowling' && state.delivery) {
      drawIncomingBall(w, pitchTopY, pitchBotY, state.delivery);
    } else if (state.phase === 'outcome' && state.ballFlight) {
      drawBallFlight(state.ballFlight);
    }

    // 6. Visible Timing Window Bar at bottom-right / bottom-center
    drawTimingMeter(w, h);

    // 7. Boundary celebration particles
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

  function getLineOffsetX(line, progress) {
    const maxSpread = 16 + progress * 20;
    if (line === 'off') return maxSpread;
    if (line === 'leg') return -maxSpread;
    return 0;
  }

  function drawIncomingBall(w, pitchTopY, pitchBotY, delivery) {
    const p = delivery.progress;
    const startY = pitchTopY + 12;
    const endY = pitchBotY - 20;
    const ballY = startY + (endY - startY) * p;
    const ballX = w * 0.5 + getLineOffsetX(delivery.line, p);

    // Target sweet-spot ring near the batter's crease
    const sweetY = startY + (endY - startY) * TIMING.SWEET_SPOT;
    const sweetX = w * 0.5 + getLineOffsetX(delivery.line, TIMING.SWEET_SPOT);
    const inSweet = Math.abs(p - TIMING.SWEET_SPOT) <= TIMING.PERFECT_TOLERANCE;

    ctx.strokeStyle = inSweet ? '#22c55e' : 'rgba(250, 204, 21, 0.55)';
    ctx.lineWidth = inSweet ? 3 : 2;
    ctx.beginPath();
    ctx.arc(sweetX, sweetY, 15, 0, Math.PI * 2);
    ctx.stroke();

    // Bounce arc shadow
    const arcLift = Math.sin(p * Math.PI) * 10;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.beginPath();
    ctx.ellipse(ballX, ballY + 4, 6, 3, 0, 0, Math.PI * 2);
    ctx.fill();

    // Cricket ball
    const radius = 5 + p * 4;
    ctx.fillStyle = '#dc2626';
    ctx.beginPath();
    ctx.arc(ballX, ballY - arcLift, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#fecaca';
    ctx.lineWidth = 1;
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

    // Good zone (yellow)
    const goodStart = TIMING.SWEET_SPOT - TIMING.GOOD_TOLERANCE;
    const goodWidth = TIMING.GOOD_TOLERANCE * 2;
    ctx.fillStyle = 'rgba(250, 204, 21, 0.45)';
    ctx.fillRect(barX + goodStart * barW, barY + 2, goodWidth * barW, barH - 4);

    // Perfect zone (green)
    const perfStart = TIMING.SWEET_SPOT - TIMING.PERFECT_TOLERANCE;
    const perfWidth = TIMING.PERFECT_TOLERANCE * 2;
    ctx.fillStyle = '#22c55e';
    ctx.fillRect(barX + perfStart * barW, barY + 2, perfWidth * barW, barH - 4);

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
    if (cleaned.length < 2) {
      dom.nicknameError.textContent = 'Please enter a nickname (at least 2 characters).';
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

    if ((e.key === 'p' || e.key === 'P' || e.key === 'Escape') && state.screen === 'match') {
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
    renderLeaderboard(dom.startLeaderboardList, StorageService.getLeaderboard());
    switchScreen('start');
  });

  dom.playAgainBtn.addEventListener('click', startNewInnings);
  dom.changePlayerBtn.addEventListener('click', () => {
    renderStartPersonalBest();
    renderLeaderboard(dom.startLeaderboardList, StorageService.getLeaderboard());
    switchScreen('start');
  });

  // =========================================================================
  // 11. INITIALIZATION
  // =========================================================================
  function init() {
    if (state.nickname) {
      dom.nicknameInput.value = state.nickname;
    }
    updateMuteUI();
    renderStartPersonalBest();
    renderLeaderboard(dom.startLeaderboardList, StorageService.getLeaderboard());
    switchScreen('start');
    state.rafId = requestAnimationFrame(gameLoop);
  }

  init();
})();
