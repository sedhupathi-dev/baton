{
  description = "baton: self-hosted handover server for Playwright automations";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      inherit (nixpkgs) lib;
      # What the build reads: everything but the docs and the Nix files, so editing those doesn't rebuild baton.
      src = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.difference ./. (
          lib.fileset.unions [
            ./docs
            ./nix
            ./flake.nix
            ./flake.lock
            ./README.md
          ]
        );
      };
    in
    {
      packages.${system}.default = pkgs.callPackage ./nix/package.nix { inherit src; };

      nixosModules.default = import ./nix/module.nix self;

      checks.${system}.module = import ./nix/test.nix self pkgs;
    };
}
