# Releasing baton

Baton is released as a git tag, `vX.Y.Z`, on `main`. Machines install a tag, not a branch: a NixOS machine pins it in
its flake (`github:sedhupathi-dev/baton/vX.Y.Z`, see [Server setup](server-setup.md)), so nothing reaches a server until its
configuration moves to the new tag.

Versions: a patch (`0.1.3`) for fixes and UI changes, a minor (`0.2.0`) when the API, the CLI or the automation SDK
changes in a way scripts or agents notice. `BATON_VERSION` is the API contract's version too.

## 1. Bring `main` up to date

Work happens on a branch. When it's ready, fast-forward `main` to it:

```sh
git checkout main
git merge --ff-only <branch>
```

## 2. Cut the release

Update [CHANGELOG.md](../CHANGELOG.md) with the version number and release date before running the script.

```sh
pnpm release 0.1.3 "what changed, in one line"
```

The script (`scripts/release.ts`):

1. refuses unless it's on `main` with a clean working tree, the tag is new and the version is newer than the current;
2. sets the version in `packages/baton/package.json` and `packages/shared/src/version.ts`;
3. runs `pnpm verify` (typecheck, lint, build, secret scan, unit and real-Chrome tests) and `pnpm release:test`, which builds the
   Nix package and uses it as installed. When `pnpm-lock.yaml` changed, the dependency hash in `nix/package.nix` is
   stale: set `hash = ""`, build, copy the hash from the error, update the lock file's sha256 in the comment above it
   (a unit test compares the two, so this shows up before a release), commit, and run the release again;
4. commits "Version X.Y.Z" (with your line as the message body) and makes the annotated tag `vX.Y.Z`.

To test the npm tarball install path without Nix (builds the package, packs with `npm pack`, verifies the tarball's
files and contents, installs with `npm install -g --prefix` into a temporary folder, and runs the full CLI and browser
checks):

```sh
pnpm release:test --npm
```

If a step fails, it undoes the version edits; nothing is committed or tagged. `--trailer "Key: value"` adds a trailer
to the commit.

For a change to `nix/` (the package or the NixOS module), also run the module's VM test before pushing:
`nix build .#checks.x86_64-linux.module -L`.

## 3. Push

```sh
git push origin main <branch> vX.Y.Z
```

The tag must be on the remote before a machine can fetch it.

## 4. Deploy

On a NixOS machine with baton as a flake input:

1. Move the tag in the input's `url`, then `nix flake update baton`.
2. Check the machine first. The service restarts: open browsers survive it, but a run that's running is cut off and
   queued again, and the step it was in runs again ([After a restart](automations.md#after-a-restart)). So deploy
   while nothing is running: `baton status` lists the runs under way and when the next one is due.
3. `nixos-rebuild switch` (with `--target-host` from another machine).
4. Check: `systemctl status baton`, `baton status` shows the new version, the web UI answers.

**Roll back:** switch to the previous NixOS generation, or move the tag back and rebuild.

Elsewhere: `nix profile upgrade` (Nix), or install the new release over the old one; then restart `baton serve`.
