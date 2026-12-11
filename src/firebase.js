import { initializeApp } from "firebase/app";
import {
  connectDatabaseEmulator,
  getDatabase,
  increment,
  onValue,
  ref,
  runTransaction,
  serverTimestamp,
  update,
} from "firebase/database";

/* ================================================================== */
/*  🔧 PASTE YOUR FIREBASE CONFIG HERE                                 */
/*  Firebase console → Project settings → Your apps → Web app → Config */
/*  `databaseURL` is required for Realtime Database.                   */
/* ================================================================== */
const firebaseConfig = {
  apiKey: "AIzaSyBio_MRp4mXSqfjXPocvt49L3HiMvYzopE",
  authDomain: "jaap-program.firebaseapp.com",
  databaseURL: "https://jaap-program-default-rtdb.firebaseio.com",
  projectId: "jaap-program",
  storageBucket: "jaap-program.firebasestorage.app",
  messagingSenderId: "552652597198",
  appId: "1:552652597198:web:275999220d0492ffc0ad9f",
};
/* ================================================================== */

// Local testing without a real project: `npm run dev:emulator`
// (sets VITE_FIREBASE_EMULATOR=true and expects `npm run emulator` running).
const USE_EMULATOR = import.meta.env.VITE_FIREBASE_EMULATOR === "true";
const EMULATOR_HOST = "127.0.0.1";
const EMULATOR_PORT = 9000;

export const isFirebaseConfigured =
  USE_EMULATOR || !Object.values(firebaseConfig).some((v) => v.includes("YOUR_"));

export const PATHS = {
  globalCount: "globalCount",
  users: "users",
  connected: ".info/connected",
};

function createDb() {
  if (!isFirebaseConfigured) return null;

  if (USE_EMULATOR) {
    const app = initializeApp({
      projectId: "demo-jaap-counter",
      databaseURL: `http://${EMULATOR_HOST}:${EMULATOR_PORT}?ns=demo-jaap-counter-default-rtdb`,
    });
    const database = getDatabase(app);
    connectDatabaseEmulator(database, EMULATOR_HOST, EMULATOR_PORT);
    return database;
  }

  return getDatabase(initializeApp(firebaseConfig));
}

/** Realtime Database instance, or `null` until the config above is filled in. */
export const db = createDb();

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Trimmed, single-spaced display name. */
export const cleanName = (raw) => raw.trim().replace(/\s+/g, " ");

/** Path-safe key for /users/{nameKey}. Same name on any device → same key. */
export const toNameKey = (displayName) =>
  displayName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");

/** A key made only of underscores would collide for every non-Latin name. */
export const isUsableNameKey = (nameKey) => /[a-z0-9]/.test(nameKey);

/**
 * Attach to /users/{nameKey}: resumes an existing record (refreshing its name
 * and affiliation), or creates { name, affiliation, count: 0, updatedAt } if
 * none exists. Creation runs as a transaction so two devices claiming the
 * same new name at once can't overwrite each other.
 * Resolves to the record's current count.
 */
export async function claimUser(nameKey, displayName, affiliation) {
  const userRef = ref(db, `${PATHS.users}/${nameKey}`);
  const result = await runTransaction(userRef, (current) => {
    if (current !== null) return; // exists → abort, keep its count as-is
    return { name: displayName, affiliation, count: 0, updatedAt: serverTimestamp() };
  });
  if (!result.committed) {
    await update(userRef, { name: displayName, affiliation, updatedAt: serverTimestamp() });
  }
  return result.snapshot.val()?.count ?? 0;
}

/** Most jaaps one write may add (10 malas). Must match database.rules.json. */
export const MAX_JAAPS_PER_WRITE = 1080;

/**
 * Add `amount` jaaps (default 1) as one atomic multi-path write. `increment()`
 * is applied on the server, so simultaneous writes from many users all land.
 */
export function addJaapToDb(nameKey, displayName, affiliation, amount = 1) {
  const userPath = `${PATHS.users}/${nameKey}`;
  return update(ref(db), {
    [PATHS.globalCount]: increment(amount),
    // Lets the rules check this user's count rose by the same amount.
    lastJaapBy: nameKey,
    [`${userPath}/count`]: increment(amount),
    [`${userPath}/name`]: displayName,
    [`${userPath}/affiliation`]: affiliation,
    [`${userPath}/updatedAt`]: serverTimestamp(),
  });
}

/** Subscribe to a path; returns the unsubscribe function. */
export function subscribe(path, onData, onError) {
  return onValue(ref(db, path), (snap) => onData(snap.val()), onError);
}
