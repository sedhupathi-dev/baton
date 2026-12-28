# VM test of the NixOS module: `nix flake check` (or `nix build .#checks.x86_64-linux.module -L`).
self: pkgs:
pkgs.testers.runNixOSTest {
  name = "baton-module";

  nodes.machine = {
    imports = [ self.nixosModules.default ];
    virtualisation.memorySize = 2048;
    users.users.alice = {
      isNormalUser = true;
      uid = 1000;
    };
    services.baton = {
      enable = true;
      user = "alice";
    };
  };

  testScript =
    { nodes, ... }:
    let
      node = "${nodes.machine.services.baton.package.nodejs}/bin/node";
    in
    ''
      import json

      def as_alice(cmd):
          return machine.succeed(f"su - alice -c '{cmd}'")

      def open_browsers():
          """Browsers the server has open; None while it isn't answering (e.g. just after a restart)."""
          code, out = machine.execute("su - alice -c 'baton status --json'")
          return json.loads(out)["browsers"]["open"] if code == 0 else None

      machine.wait_for_unit("baton.service")
      machine.wait_until_succeeds("test -S /home/alice/.baton/baton.sock")

      with subtest("baton init sets the admin password; the CLI reaches the server through its socket"):
          as_alice("echo a-long-password | baton init --yes --password-stdin")
          machine.succeed("systemctl restart baton")
          machine.wait_until_succeeds("su - alice -c 'baton status'")
          assert json.loads(as_alice("baton status --json"))["version"] == "${nodes.machine.services.baton.package.version}"

      with subtest("the web UI is served on the configured port"):
          machine.succeed("curl -sf http://127.0.0.1:4700/ | grep -q 'id=\"root\"'")

      with subtest("a browser opens on baton's own Xvfb display"):
          as_alice("baton group create team && baton profile create acct-a --group team && baton profile open acct-a")
          retry(lambda _: open_browsers() == 1)
          as_alice("baton profile close acct-a --force")

      with subtest("baton link points an automations folder at the path that survives updates"):
          as_alice("mkdir -p auto && cd auto && echo {} > package.json && baton link")
          target = machine.succeed("readlink /home/alice/auto/node_modules/@thirailabs/baton").strip()
          assert target == "/run/current-system/sw/lib/node_modules/@thirailabs/baton", target
          as_alice("cd auto && ${node} --input-type=module -e \"const m = await import(\\\"@thirailabs/baton\\\"); if (!m.defineAutomation) process.exit(1)\"")

      with subtest("a command hook of the service has sh and baton"):
          as_alice("baton hook add --on browser.opened --command \"baton status >/dev/null && echo hook-ran\"")
          as_alice("baton profile open acct-a")
          machine.wait_until_succeeds("grep -q \"] hook-ran\" /home/alice/.baton/hooks.log")
          as_alice("baton profile close acct-a --force")

      with subtest("browsers survive a restart of the service"):
          as_alice("baton profile open acct-a")
          retry(lambda _: open_browsers() == 1)
          machine.succeed("systemctl restart baton")
          retry(lambda _: open_browsers() == 1)
          as_alice("baton profile close acct-a --force")
    '';
}
