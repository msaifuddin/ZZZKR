# Releasing a new version

For maintainers. To update your own ZZZKR, see
[INSTALL.md](INSTALL.md#update).

`frontend/src/releases.json` is the only place to write a version and its
notes. The app's **Settings > About**, both servers, `CHANGELOG.md`, the
package files and the GitHub release all come from it.

`main` on GitHub is what people get when they update, so keep it equal to the
latest release plus documentation fixes. Do unfinished work on a branch, or
do not push it.

## Version numbers

- **1.0.1**: fixes only.
- **1.1.0**: something new; updating needs nothing special.
- **2.0.0**: people must do something when they update. Say what in the
  summary.
- **1.1.0-rc.1**: a candidate for your own install. It can not be published.

Set `"important": true` when people should not wait: ZZZKR stopped working
without the update, or it fixes a security problem. The notice in the app
turns yellow and says "Important update".

## Steps

1. Add an entry at the top of `frontend/src/releases.json`, with a version
   like `1.1.0-rc.1`. Write for the person using the app: what changed for
   them, one line each. Then:

   ```bash
   node scripts/release.mjs sync
   ```

2. Commit, and deploy it to your own install. This runs every test first:

   ```bash
   cd cloudflare && npm run deploy
   ```

3. Use it. Fix what you find, and repeat step 2.
4. Remove `-rc.1` from the version, set today's date, and commit:

   ```bash
   node scripts/release.mjs sync
   git add -A && git commit -m "Release 1.1.0"
   ```

5. See what would be published, then publish:

   ```bash
   node scripts/release.mjs publish
   node scripts/release.mjs publish --yes
   ```

   This pushes `main` and the tag `v1.1.0`, then creates the GitHub release
   with the notes and a `release.json` file. It uses the GitHub sign-in git
   already has, which needs write access to the repository's contents. If it
   stops half-way, run it again.

6. Deploy once more, so your own install runs the published version. Its
   **Check for updates** should then say "Up to date".

A published version never changes. If something is wrong with it, publish the
next one.

## How the app finds out

The server reads
`https://github.com/msaifuddin/ZZZKR/releases/latest/download/release.json`
at most once a day, when someone opens the app, or when an admin presses
**Check for updates**. GitHub only serves published releases at that address,
so drafts and plain commits are never offered. The code is in
`cloudflare/src/updates.ts` and `backend/app/updates.py`.
