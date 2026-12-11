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

const THEME_STORAGE_KEY = "jaap.theme";
const THEME_COLORS = { light: "#FAF7F2", dark: "#0c0a09" };
const darkQuery = () => window.matchMedia("(prefers-color-scheme: dark)");

/**
 * Light/dark theme. Follows the system setting until the user flips the
 * switch; after that their choice is saved. index.html applies the same logic
 * before first paint, so there's no flash on load.
 */
function useTheme() {
  const [saved, setSaved] = useState(() => {
    const v = storage.get(THEME_STORAGE_KEY);
    return v === "light" || v === "dark" ? v : null;
  });
  const [systemDark, setSystemDark] = useState(() => darkQuery().matches);

  useEffect(() => {
    const mq = darkQuery();
    const onChange = (e) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const theme = saved ?? (systemDark ? "dark" : "light");

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLORS[theme]);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    const next = theme === "dark" ? "light" : "dark";
    storage.set(THEME_STORAGE_KEY, next);
    setSaved(next);
  }, [theme]);

  return { theme, toggleTheme };
}

/* ------------------------------------------------------------------ */
/* Components                                                          */
/* ------------------------------------------------------------------ */

function Header({ status, theme, onToggleTheme }) {
  return (
    <header className="relative flex flex-col items-center gap-2 text-center">
      <div className="absolute right-0 top-0">
        <ThemeSwitch theme={theme} onToggle={onToggleTheme} />
      </div>
      <p className="text-xs font-semibold uppercase tracking-[0.25em] text-amber-600 dark:text-amber-500">
        BC SSA<span className="normal-case">s</span>
      </p>
      <h1 className="text-2xl font-semibold text-stone-800 dark:text-stone-100">Jaap Counter</h1>
      <SyncBadge status={status} />
    </header>
  );
}

function ThemeSwitch({ theme, onToggle }) {
  const isDark = theme === "dark";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={isDark}
      aria-label="Dark mode"
      title={isDark ? "Switch to light mode" : "Switch to dark mode"}
      onClick={onToggle}
      className="relative inline-flex h-7 w-13 shrink-0 items-center rounded-full border border-amber-200 bg-amber-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 dark:border-stone-700 dark:bg-stone-800"
    >
      <span
        aria-hidden="true"
        className={[
          "flex size-5.5 items-center justify-center rounded-full shadow transition-transform",
          isDark ? "translate-x-6.5 bg-stone-950 text-amber-400" : "translate-x-0.5 bg-white text-amber-600 dark:bg-stone-800 dark:text-amber-500",
        ].join(" ")}
      >
        {isDark ? <MoonIcon /> : <SunIcon />}
      </span>
    </button>
  );
}

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="size-3.5">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className="size-3.5">
      <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79Z" />
    </svg>
  );
}

const SYNC_STYLES = {
  live: { label: "Live Synced", dot: "bg-emerald-500", text: "text-emerald-700 dark:text-emerald-400" },
  connecting: { label: "Connecting…", dot: "bg-amber-400 animate-pulse", text: "text-stone-500 dark:text-stone-400" },
  offline: { label: "Not connected", dot: "bg-stone-300 dark:bg-stone-600", text: "text-stone-500 dark:text-stone-400" },
};

function SyncBadge({ status }) {
  const s = SYNC_STYLES[status];
  return (
    <span
      role="status"
      className={`inline-flex items-center gap-1.5 rounded-full border border-stone-200 bg-white/70 px-2.5 py-1 text-xs font-medium ${s.text} dark:border-stone-700 dark:bg-stone-900/70`}
    >
      <span aria-hidden="true" className={`size-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

function SetupNotice() {
  return (
    <div className="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
      <strong className="font-semibold">Firebase isn&apos;t set up yet.</strong> Paste your
      config into <code className="font-mono text-xs">src/firebase.js</code> to sync counts
      live. Until then, taps only update your session count.
    </div>
  );
}

function ErrorNotice({ message }) {
  return (
    <p role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/40 p-5 backdrop-blur-sm dark:bg-black/60">
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="name-prompt-title"
        onSubmit={submit}
        onKeyDown={(e) => e.key === "Escape" && canCancel && onCancel()}
        className="w-full max-w-sm rounded-3xl bg-[#FAF7F2] p-6 shadow-xl dark:bg-stone-950"
      >
        <p className="text-xs font-semibold uppercase tracking-[0.25em] text-amber-600 dark:text-amber-500">
          {canCancel ? "Change name" : "Welcome"}
        </p>
        <h2 id="name-prompt-title" className="mt-1 text-xl font-semibold text-stone-900 dark:text-stone-50">
          {canCancel ? "Who's chanting?" : "Enter your name to begin"}
        </h2>
        <p className="mt-2 text-sm text-stone-500 dark:text-stone-400">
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
          className="mt-5 w-full rounded-full border border-amber-300 bg-white px-4 py-2.5 text-stone-800 placeholder:text-stone-400 focus:border-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-400/40 disabled:opacity-60 dark:border-amber-700 dark:bg-stone-800 dark:text-stone-100 dark:placeholder:text-stone-500"
        />
        {error && (
          <p id="name-error" role="alert" className="mt-2 text-sm text-red-700 dark:text-red-400">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          {canCancel && (
            <button
              type="button"
              onClick={onCancel}
              disabled={saving}
              className="rounded-full px-4 py-2 text-sm font-medium text-stone-500 hover:bg-stone-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 dark:text-stone-400 dark:hover:bg-stone-800"
            >
              Cancel
            </button>
          )}
          <button
            type="submit"
            disabled={blank || saving}
            className="rounded-full bg-amber-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-amber-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-stone-300 dark:focus-visible:ring-offset-stone-900 dark:disabled:bg-stone-700"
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
      <p className="min-w-0 truncate text-sm text-stone-500 dark:text-stone-400">
        Chanting as <span className="font-semibold text-stone-800 dark:text-stone-100">{name}</span>
      </p>
      <button
        type="button"
        onClick={onEdit}
        className="shrink-0 rounded-full border border-amber-200 px-3 py-1.5 text-sm font-medium text-amber-700 transition-colors hover:bg-amber-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 dark:border-amber-800/60 dark:text-amber-400 dark:hover:bg-amber-900/30"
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
        className="text-sm font-medium uppercase tracking-widest text-stone-500 dark:text-stone-400"
      >
        Universal Jaap Count
      </h2>
      <p
        aria-live="polite"
        className="mt-2 text-6xl font-bold tabular-nums tracking-tight text-stone-900 sm:text-7xl dark:text-stone-50"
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
      className="flex items-center justify-between rounded-2xl border border-amber-200/70 bg-[#FAF7F2] px-5 py-4 dark:border-stone-800 dark:bg-stone-950"
    >
      <h2 id="session-label" className="text-sm font-medium text-stone-600 dark:text-stone-300">
        Your Session Count
      </h2>
      <p className="text-2xl font-semibold tabular-nums text-amber-700 dark:text-amber-400">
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
        "focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 focus-visible:ring-offset-4 focus-visible:ring-offset-white dark:focus-visible:ring-offset-stone-900",
        "touch-manipulation [-webkit-tap-highlight-color:transparent]",
        pulsing ? "scale-95 ring-[14px] ring-amber-400/30" : "scale-100 ring-0 ring-amber-400/0",
      ].join(" ")}
    >
      +1 Jaap
    </button>
  );
}

function Footer() {
  return (
    <footer className="mt-auto pt-4 text-center text-xs text-stone-400 dark:text-stone-500">
      Brought to you by{" "}
      <span className="font-semibold text-amber-700 dark:text-amber-400">SFU SSA</span>
    </footer>
  );
}

function Hint() {
  return (
    <p className="text-center text-sm text-stone-500 dark:text-stone-400">
      Tap the button or press{" "}
      <kbd className="rounded-md border border-stone-300 bg-white px-1.5 py-0.5 font-mono text-xs text-stone-700 shadow-sm dark:border-stone-600 dark:bg-stone-800 dark:text-stone-300">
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
  const { theme, toggleTheme } = useTheme();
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
    <div className="min-h-dvh bg-[#FAF7F2] text-stone-800 antialiased dark:bg-stone-950 dark:text-stone-100">
      <main
        inert={promptOpen}
        className="mx-auto flex min-h-dvh w-full max-w-md flex-col gap-6 px-5 py-10"
      >
        <Header status={syncStatus} theme={theme} onToggleTheme={toggleTheme} />

        {!db && <SetupNotice />}
        {errorMessage && <ErrorNotice message={errorMessage} />}

        <div className="flex flex-col gap-8 rounded-3xl border border-amber-200/70 bg-white/70 p-5 shadow-sm dark:border-stone-800 dark:bg-stone-900/70">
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

        <Footer />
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
