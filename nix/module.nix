# NixOS module: `services.baton`. Runs `baton serve` as a system service under a user's own account, so the CLI on
# that account reaches it through its socket (BATON_HOME, default ~/.baton) with no sign-in.
#
# Once after the first start, as that user: `baton init` for the admin password (the address and port come from here).
self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.baton;
  # Stays the same across updates, unlike the package's store path: `baton link` points automation folders here.
  stablePackage = "/run/current-system/sw/lib/node_modules/@thirailabs/baton";
in
{
  options.services.baton = {
    enable = lib.mkEnableOption "baton, the handover server for Playwright automations";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      defaultText = lib.literalExpression "baton's own package";
      description = "The baton package.";
    };

    user = lib.mkOption {
      type = lib.types.str;
      example = "alice";
      description = "The account baton runs as. Its browsers, profiles and runs are kept in that account's BATON_HOME.";
    };

    home = lib.mkOption {
      type = lib.types.str;
      default = "${config.users.users.${cfg.user}.home}/.baton";
      defaultText = lib.literalExpression ''"''${config.users.users.<user>.home}/.baton"'';
      description = "BATON_HOME: everything baton keeps (database, browser profiles, run files).";
    };

    host = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      example = "0.0.0.0";
      description = "Address the web UI and API listen on. Baton only answers this machine and private LAN addresses.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 4700;
      description = "Port of the web UI and API. This module doesn't open it in the firewall.";
    };

    browser = lib.mkOption {
      type = lib.types.package;
      default = pkgs.chromium;
      defaultText = lib.literalExpression "pkgs.chromium";
      example = lib.literalExpression "pkgs.google-chrome";
      description = "The browser baton starts (put on the service's PATH). Google Chrome needs allowUnfree.";
    };

    fonts = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Install Noto fonts (most scripts, and emoji), so pages render as on a desktop.";
    };
  };

  config = lib.mkIf cfg.enable {
    environment.systemPackages = [ cfg.package ];
    environment.pathsToLink = [ "/lib/node_modules" ];
    environment.variables.BATON_PACKAGE = stablePackage;

    fonts.packages = lib.mkIf cfg.fonts [
      pkgs.noto-fonts
      pkgs.noto-fonts-color-emoji
    ];

    systemd.services.baton = {
      description = "baton";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];
      # What a command hook can use: it runs with `sh -c`, and may call `baton` (docs/hooks.md). A service gets
      # neither by default.
      path = [
        cfg.browser
        cfg.package
        pkgs.bash
      ];
      environment = {
        BATON_HOME = cfg.home;
        BATON_HOST = cfg.host;
        BATON_PORT = toString cfg.port;
        BATON_PACKAGE = stablePackage;
      };
      serviceConfig = {
        User = cfg.user;
        ExecStart = "${lib.getExe cfg.package} serve";
        Restart = "on-failure";
        RestartSec = 5;
        UMask = "0077";
        # Browsers are separate processes. Without this, a restart (also by `nixos-rebuild switch`) would kill them
        # with the server; with it, the restarted server reattaches to them. The watchdog closes them if baton stays
        # down.
        KillMode = "process";
      };
    };
  };
}
