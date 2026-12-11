# Collaborative Jaap Counter

A shared jaap counter. Everyone's taps, and each full loop of the chant audio,
add to one live Universal count and leaderboard, synced with Firebase
Realtime Database.

Built with React, Vite, Tailwind CSS v4 and Firebase.

## Run locally

```bash
npm install
npm run dev
```

The Firebase config is in `src/firebase.js`. Database security rules are in
`database.rules.json`; paste them into Firebase console → Realtime Database →
Rules.

### Test without Firebase

Run these in two terminals. They use a local Firebase emulator (needs Java).

```bash
npm run emulator
```

```bash
npm run dev:emulator
```

## Deploy

Every push to `main` builds the site and publishes it to GitHub Pages
(`.github/workflows/deploy.yml`).
