# The `baton` package: built from this repo with the pnpm lockfile, entirely offline.
#
# The build runs `pnpm release:build` (bundles, web UI, SDK types into release/), then installs the production
# dependencies of @thirailabs/baton flat next to the bundles. The result is a regular Node package at
# $out/lib/node_modules/@thirailabs/baton, with `baton` in $out/bin: it runs this package's node, with Xvfb at the
# end of its PATH (an Xvfb already on PATH wins); the browser comes from the NixOS module or the user's PATH.
{
  lib,
  stdenvNoCC,
  nodejs_26,
  pnpm_12,
  fetchPnpmDeps,
  pnpmConfigHook,
  makeWrapper,
  xvfb,
  src,
}:
let
  nodejs = nodejs_26;
  pnpm = pnpm_12;
  version = (lib.importJSON (src + "/packages/baton/package.json")).version;
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "baton";
  inherit version src;

  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs) pname version src;
    inherit pnpm;
    fetcherVersion = 5;
    # Changes whenever pnpm-lock.yaml does: set to "", build, and copy the hash from the error. Then put the lock
    # file's sha256 below (`sha256sum pnpm-lock.yaml`): a test compares it, so a stale hash shows up without Nix.
    # pnpm-lock.yaml: d9bdf2d2de9be7d3bc5542dbb7266e625f60d8ef6f66f655d8b53873fbc31110
    hash = "sha256-ptyASyaHF7egjRmRxkyyc+ReLaEFEkAIKVRYIlMx34Y=";
  };

  nativeBuildInputs = [
    nodejs
    pnpm
    pnpmConfigHook
    makeWrapper
  ];

  buildPhase = ''
    runHook preBuild
    pnpm release:build
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    # Only what the bundles import at run time: the production dependencies of @thirailabs/baton and the internal
    # packages it's made of, flat (hoisted) in one node_modules.
    rm -rf node_modules packages/*/node_modules fixtures/*/node_modules examples/*/node_modules
    pnpm install --offline --frozen-lockfile --ignore-scripts --prod \
      --config.node-linker=hoisted --filter '@thirailabs/baton...'

    pkg=$out/lib/node_modules/@thirailabs/baton
    mkdir -p "$pkg/node_modules"
    cp -r release/. "$pkg/"
    # Workspace packages are already in the bundles (and are symlinks into the build folder); the glob skips .bin
    # and pnpm's other dot-entries.
    for dep in node_modules/*; do
      case "''${dep#node_modules/}" in @baton | @thirailabs) continue ;; esac
      cp -rL "$dep" "$pkg/node_modules/"
    done

    makeWrapper ${lib.getExe nodejs} $out/bin/baton \
      --add-flags "$pkg/dist/bin.js" \
      --suffix PATH : ${lib.makeBinPath [ xvfb ]}

    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    $out/bin/baton --help | grep -q 'baton <command>'
    ${lib.getExe nodejs} --input-type=module \
      -e "const m = await import('$out/lib/node_modules/@thirailabs/baton/dist/index.js'); if (!m.defineAutomation) process.exit(1);"
    runHook postInstallCheck
  '';

  passthru = { inherit nodejs; };

  meta = {
    description = "Self-hosted handover server for Playwright automations";
    mainProgram = "baton";
    platforms = lib.platforms.linux;
  };
})
