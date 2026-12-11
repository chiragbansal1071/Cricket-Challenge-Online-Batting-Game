/**
 * Cricket Challenge — Firebase Integration (Anonymous Auth + Cloud Firestore)
 *
 * - Initializes Firebase Web SDK (Spark-compatible: Auth + Firestore only).
 * - Signs in anonymously with browser persistence.
 * - Subscribes to the top-10 global leaderboard ordered by `bestScore` desc.
 * - Saves completed innings scores via a Firestore transaction only when
 *   the new score beats the player's stored `bestScore`.
 */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import {
  getAuth,
  signInAnonymously,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
  inMemoryPersistence,
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  query,
  orderBy,
  limit,
  onSnapshot,
  runTransaction,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

const firebaseConfig = {
  apiKey: 'AIzaSyCheGFBGRN8Tr2HDCxdinG6ll3QvYq9gMY',
  authDomain: 'cricket-challenge-online-6ee99.firebaseapp.com',
  projectId: 'cricket-challenge-online-6ee99',
  storageBucket: 'cricket-challenge-online-6ee99.firebasestorage.app',
  messagingSenderId: '474708119429',
  appId: '1:474708119429:web:85c0610aa29ac12ae5beec',
};

const LEADERBOARD_COLLECTION = 'leaderboard';
const MAX_SCORE = 432;

const cloudState = {
  status: 'loading', // 'loading' | 'cloud' | 'offline' | 'permission-denied'
  uid: null,
  cloudBestScore: null, // null = unknown or no doc yet, number = known bestScore
  hasCloudDoc: false,
  entries: [],
  errorMessage: '',
};

let app = null;
let auth = null;
let db = null;
let unsubscribeLeaderboard = null;
let authInitialized = false;
const listeners = new Set();

function notifyListeners() {
  const snapshot = getCloudSnapshot();
  listeners.forEach((cb) => {
    try {
      cb(snapshot);
    } catch (err) {
      console.error('[CricketCloud] Listener callback error:', err);
    }
  });
}

function getCloudSnapshot() {
  return {
    status: cloudState.status,
    uid: cloudState.uid,
    cloudBestScore: cloudState.cloudBestScore,
    hasCloudDoc: cloudState.hasCloudDoc,
    entries: cloudState.entries.slice(),
    errorMessage: cloudState.errorMessage,
  };
}

function classifyFirestoreError(err) {
  const code = err?.code || '';
  if (code === 'permission-denied') {
    return {
      status: 'permission-denied',
      message: 'Cloud leaderboard access denied. Local gameplay remains available.',
    };
  }
  return {
    status: 'offline',
    message: 'Cloud leaderboard is currently offline. Local gameplay remains available.',
  };
}

async function configureAuthPersistence(authInstance) {
  try {
    await setPersistence(authInstance, browserLocalPersistence);
  } catch (err) {
    console.warn('[CricketCloud] Local persistence unavailable, falling back:', err);
    try {
      await setPersistence(authInstance, browserSessionPersistence);
    } catch {
      await setPersistence(authInstance, inMemoryPersistence);
    }
  }
}

async function fetchOwnCloudBest(uid) {
  if (!db || !uid) return;
  try {
    const playerRef = doc(db, LEADERBOARD_COLLECTION, uid);
    const snap = await getDoc(playerRef);
    if (snap.exists()) {
      const data = snap.data();
      cloudState.hasCloudDoc = true;
      cloudState.cloudBestScore = typeof data.bestScore === 'number' ? data.bestScore : 0;
    } else {
      cloudState.hasCloudDoc = false;
      cloudState.cloudBestScore = null;
    }
    notifyListeners();
  } catch (err) {
    console.warn('[CricketCloud] Could not read player cloud record:', err);
  }
}

function subscribeToTopLeaderboard() {
  if (!db) return;
  if (unsubscribeLeaderboard) {
    unsubscribeLeaderboard();
    unsubscribeLeaderboard = null;
  }

  const q = query(
    collection(db, LEADERBOARD_COLLECTION),
    orderBy('bestScore', 'desc'),
    limit(10)
  );

  unsubscribeLeaderboard = onSnapshot(
    q,
    (snapshot) => {
      const list = [];
      snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        list.push({
          uid: docSnap.id,
          playerName: typeof data.playerName === 'string' ? data.playerName : 'Player',
          bestScore: typeof data.bestScore === 'number' ? data.bestScore : 0,
        });
      });

      cloudState.entries = list;
      cloudState.status = 'cloud';
      cloudState.errorMessage = '';

      // Update cached own best if present in top 10
      if (cloudState.uid) {
        const mine = list.find((item) => item.uid === cloudState.uid);
        if (mine) {
          cloudState.hasCloudDoc = true;
          cloudState.cloudBestScore = mine.bestScore;
        }
      }

      notifyListeners();
    },
    (err) => {
      console.error('[CricketCloud] Leaderboard listener error:', err);
      const classified = classifyFirestoreError(err);
      cloudState.status = classified.status;
      cloudState.errorMessage = classified.message;
      notifyListeners();
    }
  );
}

function cleanupListeners() {
  if (unsubscribeLeaderboard) {
    unsubscribeLeaderboard();
    unsubscribeLeaderboard = null;
  }
}

async function initCloud() {
  if (authInitialized) return;
  authInitialized = true;

  try {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getFirestore(app);

    await configureAuthPersistence(auth);

    onAuthStateChanged(auth, async (user) => {
      if (user) {
        cloudState.uid = user.uid;
        subscribeToTopLeaderboard();
        await fetchOwnCloudBest(user.uid);
      } else {
        try {
          await signInAnonymously(auth);
        } catch (signInErr) {
          console.error('[CricketCloud] Anonymous sign-in failed:', signInErr);
          cloudState.status = 'offline';
          cloudState.errorMessage = 'Cloud sign-in unavailable. Playing in offline mode.';
          notifyListeners();
        }
      }
    });
  } catch (err) {
    console.error('[CricketCloud] Firebase initialization failed:', err);
    cloudState.status = 'offline';
    cloudState.errorMessage = 'Cloud services unavailable. Local gameplay remains active.';
    notifyListeners();
  }
}

/**
 * Saves a completed innings score to Firestore using a transaction.
 * Only creates a document or updates when `score > stored bestScore`.
 * Never called per delivery.
 */
async function saveCompletedInnings(rawName, rawScore) {
  const playerName = String(rawName || '').trim().slice(0, 20);
  const score = Math.min(MAX_SCORE, Math.max(0, Math.trunc(Number(rawScore) || 0)));

  if (!playerName || playerName.length < 1 || playerName.length > 20) {
    return { ok: false, reason: 'invalid-name', message: 'Invalid player name.' };
  }

  if (!db || !auth || !auth.currentUser) {
    return {
      ok: false,
      reason: 'offline',
      message: 'Cloud offline — score saved locally only.',
    };
  }

  const uid = auth.currentUser.uid;

  // Avoid unnecessary write transaction if we already know stored cloud best is >= score
  if (cloudState.hasCloudDoc && cloudState.cloudBestScore !== null && score <= cloudState.cloudBestScore) {
    return {
      ok: true,
      updated: false,
      bestScore: cloudState.cloudBestScore,
      message: `Cloud best remains ${cloudState.cloudBestScore} runs (not beaten).`,
    };
  }

  const playerRef = doc(db, LEADERBOARD_COLLECTION, uid);

  try {
    const result = await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(playerRef);
      if (!snap.exists()) {
        transaction.set(playerRef, {
          playerName,
          bestScore: score,
          updatedAt: serverTimestamp(),
        });
        return { updated: true, created: true, bestScore: score };
      }

      const existing = snap.data();
      const currentBest = typeof existing.bestScore === 'number' ? existing.bestScore : 0;

      if (score > currentBest) {
        transaction.update(playerRef, {
          playerName,
          bestScore: score,
          updatedAt: serverTimestamp(),
        });
        return { updated: true, created: false, bestScore: score };
      }

      return { updated: false, created: false, bestScore: currentBest };
    });

    cloudState.hasCloudDoc = true;
    cloudState.cloudBestScore = result.bestScore;
    cloudState.status = 'cloud';
    notifyListeners();

    if (result.updated) {
      return {
        ok: true,
        updated: true,
        bestScore: result.bestScore,
        message: result.created
          ? `Saved ${result.bestScore} runs to the global Cloud leaderboard!`
          : `New Cloud Best! Updated global leaderboard to ${result.bestScore} runs.`,
      };
    }

    return {
      ok: true,
      updated: false,
      bestScore: result.bestScore,
      message: `Cloud best remains ${result.bestScore} runs (higher score kept).`,
    };
  } catch (err) {
    console.error('[CricketCloud] Transaction save failed:', err);
    const classified = classifyFirestoreError(err);
    cloudState.status = classified.status;
    cloudState.errorMessage = classified.message;
    notifyListeners();

    return {
      ok: false,
      reason: classified.status,
      message:
        classified.status === 'permission-denied'
          ? 'Cloud save blocked by permissions. Local score saved.'
          : 'Cloud save failed (offline). Local score saved.',
    };
  }
}

window.CricketCloud = {
  subscribe(cb) {
    listeners.add(cb);
    cb(getCloudSnapshot());
    return () => listeners.delete(cb);
  },
  getSnapshot: getCloudSnapshot,
  saveCompletedInnings,
};

window.dispatchEvent(new CustomEvent('cricket-cloud-ready'));

window.addEventListener('beforeunload', cleanupListeners);
window.addEventListener('pagehide', cleanupListeners);

initCloud();
