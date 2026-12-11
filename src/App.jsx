import { useCallback, useEffect, useRef, useState } from "react";
import AudioPlayer from "./components/AudioPlayer.jsx";
import Leaderboard from "./components/Leaderboard.jsx";
import {
  PATHS,
  addJaapToDb,
  claimUser,
  cleanName,
  db,
  isUsableNameKey,
  subscribe,
  toNameKey,
} from "./firebase.js";

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

const TAP_COOLDOWN_MS = 200;
const PULSE_MS = 160;
const CLAIM_TIMEOUT_MS = 10_000;
const MAX_NAME_LENGTH = 32;

const STORAGE_KEYS = {
  displayName: "jaap.displayName",
  nameKey: "jaap.nameKey",
};

const JAAP_SOURCE = { manual: "manual", audio: "audio" };

const formatCount = (n) => n.toLocaleString();

const withTimeout = (promise, ms, message) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

const storage = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null; // storage unavailable (private mode, etc.)
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* storage unavailable */
    }
  },
};

/** Name + key saved in this browser, or nulls if the user hasn't chosen yet. */
function readStoredIdentity() {
  const displayName = storage.get(STORAGE_KEYS.displayName);
  const nameKey = storage.get(STORAGE_KEYS.nameKey);
  // Both must be present and agree; older versions saved only a default name.
  if (displayName && nameKey && toNameKey(displayName) === nameKey) {
    return { displayName, nameKey };
  }
  return { displayName: null, nameKey: null };
}

/* ------------------------------------------------------------------ */
/* Hooks                                                               */
/* ------------------------------------------------------------------ */

function useIdentity() {
  const [identity, setIdentityState] = useState(readStoredIdentity);

  const setIdentity = useCallback((displayName, nameKey) => {
    storage.set(STORAGE_KEYS.displayName, displayName);
    storage.set(STORAGE_KEYS.nameKey, nameKey);
    setIdentityState({ displayName, nameKey });
  }, []);

  return { ...identity, setIdentity };
}

/** Live /globalCount, /users and connection state from Firebase. */
function useLiveData() {
  const [globalCount, setGlobalCount] = useState(0);
  const [users, setUsers] = useState(null);
  const [usersLoaded, setUsersLoaded] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!db) return;
    const onError = (err) => setError(err?.message || "Couldn't read from Firebase.");

    const unsubs = [
      subscribe(PATHS.connected, (v) => setConnected(v === true)),
      subscribe(PATHS.globalCount, (v) => setGlobalCount(Number(v) || 0), onError),
      subscribe(
        PATHS.users,
        (v) => {
          setUsers(v);
          setUsersLoaded(true);
        },
        onError,
      ),
    ];
    return () => unsubs.forEach((off) => off());
  }, []);

  return { globalCount, users, usersLoaded, connected, error };
}

/**
 * Accepts or rejects a +1. The double-tap cooldown applies only to manual
 * input (button, Spacebar); audio loops are de-duplicated by the player, and a
 * tap landing within 200ms of a loop ending must not swallow that loop.
 */
function useTapGate({ cooldownMs = TAP_COOLDOWN_MS } = {}) {
  const lastManualTapRef = useRef(-Infinity);

  return useCallback(
    (source) => {
      if (source !== JAAP_SOURCE.manual) return true;
      const now = performance.now();
      if (now - lastManualTapRef.current < cooldownMs) return false;
      lastManualTapRef.current = now;
      return true;
    },
    [cooldownMs],
  );
}

/** Elements where Spacebar should keep its native meaning. */
function isTypingOrControlTarget(el) {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  // Buttons already fire `click` on Space natively; handling it here too
  // would double-count when the +1 button has focus.
  return ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(el.tagName);
}

/** Calls `onPress` on Spacebar anywhere on the page, unless typing/disabled. */
function useSpacebar(onPress, enabled = true) {
  const handlerRef = useRef(onPress);
  const enabledRef = useRef(enabled);
  useEffect(() => {
    handlerRef.current = onPress;
    enabledRef.current = enabled;
  }, [onPress, enabled]);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.code !== "Space" && e.key !== " ") return;
      if (!enabledRef.current) return;
      if (e.repeat) return; // holding Space shouldn't auto-fire
      if (isTypingOrControlTarget(e.target)) return;

      e.preventDefault(); // stop page scroll
      handlerRef.current();
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

/** Short-lived boolean for press feedback; re-triggerable. */
function usePulse(durationMs = PULSE_MS) {
  const [active, setActive] = useState(false);
  const timerRef = useRef(null);

  const trigger = useCallback(() => {
    clearTimeout(timerRef.current);
    setActive(true);
    timerRef.current = setTimeout(() => setActive(false), durationMs);
  }, [durationMs]);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  return [active, trigger];
}

/* ------------------------------------------------------------------ */
/* Components                                                          */
/* ------------------------------------------------------------------ */

function Header({ status }) {
  return (
    <header className="flex flex-col items-center gap-2 text-center">
      <p className="text-xs font-semibold uppercase tracking-[0.25em] text-amber-600">
        Collaborative
      </p>
      <h1 className="text-2xl font-semibold text-stone-800">Jaap Counter</h1>
      <SyncBadge status={status} />
    </header>
  );
}

const SYNC_STYLES = {
  live: { label: "Live Synced", dot: "bg-emerald-500", text: "text-emerald-700" },
  connecting: { label: "Connecting…", dot: "bg-amber-400 animate-pulse", text: "text-stone-500" },
  offline: { label: "Not connected", dot: "bg-stone-300", text: "text-stone-500" },
};

function SyncBadge({ status }) {
  const s = SYNC_STYLES[status];
  return (
    <span
      role="status"
      className={`inline-flex items-center gap-1.5 rounded-full border border-stone-200 bg-white/70 px-2.5 py-1 text-xs font-medium ${s.text}`}
    >
      <span aria-hidden="true" className={`size-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

function SetupNotice() {
  return (
    <div className="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <strong className="font-semibold">Firebase isn&apos;t set up yet.</strong> Paste your
      config into <code className="font-mono text-xs">src/firebase.js</code> to sync counts
      live. Until then, taps only update your session count.
    </div>
  );
}

function ErrorNotice({ message }) {
  return (
    <p role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
      {message}
    </p>
  );
}

/**
 * Modal asking for a name. Used on first visit (can't be dismissed) and by
 * "Edit Name" (can be cancelled). `onSubmit` may throw; its message is shown.
 */
function NamePrompt({ initialName, canCancel, onSubmit, onCancel }) {
  const [draft, setDraft] = useState(initialName);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.select();
  }, []);

  const name = cleanName(draft);
  const blank = name === "";

  const submit = async (e) => {
    e.preventDefault();
    if (blank || saving) return;
    if (!isUsableNameKey(toNameKey(name))) {
      setError("Please include at least one English letter or number (a–z, 0–9).");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSubmit(name);
    } catch (err) {
      setError(err?.message || "Something went wrong. Please try again.");
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/40 p-5 backdrop-blur-sm">
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="name-prompt-title"
        onSubmit={submit}
        onKeyDown={(e) => e.key === "Escape" && canCancel && onCancel()}
        className="w-full max-w-sm rounded-3xl bg-[#FAF7F2] p-6 shadow-xl"
      >
        <p className="text-xs font-semibold uppercase tracking-[0.25em] text-amber-600">
          {canCancel ? "Change name" : "Welcome"}
        </p>
        <h2 id="name-prompt-title" className="mt-1 text-xl font-semibold text-stone-900">
          {canCancel ? "Who's chanting?" : "Enter your name to begin"}
        </h2>
        <p className="mt-2 text-sm text-stone-500">
          Use the same name on any device to continue your count.
        </p>

        <label htmlFor="name-input" className="sr-only">
          Your name
        </label>
        <input
          ref={inputRef}
          id="name-input"
          value={draft}
          maxLength={MAX_NAME_LENGTH}
          onChange={(e) => {
            setDraft(e.target.value);
            setError("");
          }}
          placeholder="Your name"
          autoComplete="nickname"
          autoFocus
          disabled={saving}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? "name-error" : undefined}
          className="mt-5 w-full rounded-full border border-amber-300 bg-white px-4 py-2.5 text-stone-800 placeholder:text-stone-400 focus:border-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-400/40 disabled:opacity-60"
        />
        {error && (
          <p id="name-error" role="alert" className="mt-2 text-sm text-red-700">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          {canCancel && (
            <button
              type="button"
              onClick={onCancel}
              disabled={saving}
              className="rounded-full px-4 py-2 text-sm font-medium text-stone-500 hover:bg-stone-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              Cancel
            </button>
          )}
          <button
            type="submit"
            disabled={blank || saving}
            className="rounded-full bg-amber-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-amber-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-stone-300"
          >
            {saving ? "Joining…" : canCancel ? "Save" : "Start chanting"}
          </button>
        </div>
      </form>
    </div>
  );
}

function NameBar({ name, onEdit }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <p className="min-w-0 truncate text-sm text-stone-500">
        Chanting as <span className="font-semibold text-stone-800">{name}</span>
      </p>
      <button
        type="button"
        onClick={onEdit}
        className="shrink-0 rounded-full border border-amber-200 px-3 py-1.5 text-sm font-medium text-amber-700 transition-colors hover:bg-amber-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
      >
        Edit Name
      </button>
    </div>
  );
}

function UniversalCount({ value }) {
  return (
    <section aria-labelledby="universal-label" className="text-center">
      <h2
        id="universal-label"
        className="text-sm font-medium uppercase tracking-widest text-stone-500"
      >
        Universal Jaap Count
      </h2>
      <p
        aria-live="polite"
        className="mt-2 text-6xl font-bold tabular-nums tracking-tight text-stone-900 sm:text-7xl"
      >
        {formatCount(value)}
      </p>
    </section>
  );
}

function SessionCount({ value }) {
  return (
    <section
      aria-labelledby="session-label"
      className="flex items-center justify-between rounded-2xl border border-amber-200/70 bg-[#FAF7F2] px-5 py-4"
    >
      <h2 id="session-label" className="text-sm font-medium text-stone-600">
        Your Session Count
      </h2>
      <p className="text-2xl font-semibold tabular-nums text-amber-700">
        {formatCount(value)}
      </p>
    </section>
  );
}

function JaapButton({ onTap, pulsing }) {
  return (
    <button
      type="button"
      onClick={onTap}
      className={[
        "relative mx-auto flex size-48 select-none items-center justify-center rounded-full",
        "bg-amber-600 text-white shadow-lg shadow-amber-600/30",
        "text-3xl font-bold tracking-tight",
        "transition-all duration-150 ease-out",
        "hover:bg-amber-700 active:scale-95",
        "focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 focus-visible:ring-offset-4 focus-visible:ring-offset-white",
        "touch-manipulation [-webkit-tap-highlight-color:transparent]",
        pulsing ? "scale-95 ring-[14px] ring-amber-400/30" : "scale-100 ring-0 ring-amber-400/0",
      ].join(" ")}
    >
      +1 Jaap
    </button>
  );
}

function Hint() {
  return (
    <p className="text-center text-sm text-stone-500">
      Tap the button or press{" "}
      <kbd className="rounded-md border border-stone-300 bg-white px-1.5 py-0.5 font-mono text-xs text-stone-700 shadow-sm">
        Space
      </kbd>
    </p>
  );
}

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */

export default function App() {
  const { displayName, nameKey, setIdentity } = useIdentity();
  const live = useLiveData();
  const acceptTap = useTapGate();
  const [pulsing, triggerPulse] = usePulse();
  const [sessionCount, setSessionCount] = useState(0);
  const [isEditingName, setIsEditingName] = useState(false);
  const [writeError, setWriteError] = useState("");

  const hasName = Boolean(nameKey);
  const promptOpen = !hasName || isEditingName;

  // Latest identity for callbacks without re-creating them on every change.
  const identityRef = useRef({ displayName, nameKey });
  useEffect(() => {
    identityRef.current = { displayName, nameKey };
  }, [displayName, nameKey]);

  // The one "+1 Jaap" handler: button, Spacebar and audio loops all land here.
  const addJaap = useCallback(
    (source) => {
      const { displayName: name, nameKey: key } = identityRef.current;
      if (!key) return; // no name yet → nothing to credit
      if (!acceptTap(source)) return;

      triggerPulse();
      setSessionCount((c) => c + 1);

      if (db) {
        addJaapToDb(key, name).catch((err) =>
          setWriteError(`Couldn't save your jaap: ${err?.message || "unknown error"}`),
        );
      }
    },
    [acceptTap, triggerPulse],
  );

  const handleManualTap = useCallback(() => addJaap(JAAP_SOURCE.manual), [addJaap]);
  const handleLoopComplete = useCallback(() => addJaap(JAAP_SOURCE.audio), [addJaap]);

  useSpacebar(handleManualTap, !promptOpen);

  const handleNameSubmit = async (name) => {
    const key = toNameKey(name);
    if (db) {
      await withTimeout(
        claimUser(key, name),
        CLAIM_TIMEOUT_MS,
        "Couldn't reach the database. Check your Firebase config and rules.",
      );
    }
    if (key !== nameKey) setSessionCount(0); // new identity = new session
    setIdentity(name, key);
    setIsEditingName(false);
    setWriteError("");
  };

  const syncStatus = !db ? "offline" : live.connected ? "live" : "connecting";
  const errorMessage = writeError || live.error;

  return (
    <div className="min-h-dvh bg-[#FAF7F2] text-stone-800 antialiased">
      <main
        inert={promptOpen}
        className="mx-auto flex min-h-dvh w-full max-w-md flex-col gap-6 px-5 py-10"
      >
        <Header status={syncStatus} />

        {!db && <SetupNotice />}
        {errorMessage && <ErrorNotice message={errorMessage} />}

        <div className="flex flex-col gap-8 rounded-3xl border border-amber-200/70 bg-white/70 p-5 shadow-sm">
          {hasName && <NameBar name={displayName} onEdit={() => setIsEditingName(true)} />}
          <UniversalCount value={live.globalCount} />
          <JaapButton onTap={handleManualTap} pulsing={pulsing} />
          <SessionCount value={sessionCount} />
          <Hint />
        </div>

        <AudioPlayer onLoopComplete={handleLoopComplete} />

        <Leaderboard
          users={live.users}
          currentNameKey={nameKey}
          loading={Boolean(db) && !live.usersLoaded}
        />
      </main>

      {promptOpen && (
        <NamePrompt
          initialName={displayName ?? ""}
          canCancel={hasName}
          onSubmit={handleNameSubmit}
          onCancel={() => setIsEditingName(false)}
        />
      )}
    </div>
  );
}
