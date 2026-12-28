# Reaching baton from elsewhere

Whoever signs in to baton controls browsers that are signed in to your accounts. Choose the narrowest way that does
the job:

1. **A VPN or an SSH tunnel.** Baton stays unreachable from the internet.
2. **A reverse proxy with https in front of baton**, if it has to open from any browser.

Never forward baton's port on your router, and never listen on a public address. Baton has no TLS of its own, so
passwords and cookies would cross the internet readable (baton refuses such requests, but the password is already
sent by then).

## A VPN or an SSH tunnel

With a VPN that gives devices private addresses (WireGuard, a router's VPN, a Tailscale subnet router), there is
nothing to change: baton sees a local network address. Open `http://<address or machine name>:4700`.

With SSH: `ssh -L 4700:127.0.0.1:4700 <server>`, then `http://127.0.0.1:4700`.

## With Tailscale

**Tailscale's own addresses** (`100.64.0.0/10`) don't count as the local network: internet providers use the same
range. Use `tailscale serve`, which gives the baton machine an https address inside your tailnet and passes requests
on to baton. You reach baton from another computer signed in to the same tailnet, with nothing open to the public
internet.

1. **Install Tailscale** on the baton machine (Linux):

   ```sh
   curl -fsSL https://tailscale.com/install.sh | sh
   ```

   Install Tailscale on the other computer you will use to open baton as well (see
   [tailscale.com/download](https://tailscale.com/download)).

2. **Sign in** on the baton machine:

   ```sh
   sudo tailscale up
   ```

   Open the link printed in the terminal and sign in to your Tailscale account. Sign in to the same account on the
   other computer.

3. **Turn on https names** in the [Tailscale admin console](https://login.tailscale.com/admin): open **DNS**, turn on
   **MagicDNS** if it isn't on already, and under **HTTPS Certificates** select **Enable HTTPS**. (Publicly trusted
   certificates publish the machine and tailnet name in Certificate Transparency logs.)

4. **Start `tailscale serve`** on the baton machine to proxy your tailnet https address to baton on `127.0.0.1:4700`:

   ```sh
   sudo tailscale serve --bg 4700
   ```

   The `--bg` flag keeps it running in the background across reboots. The command prints your machine's https address,
   such as `https://box.tailnet-name.ts.net` (run `tailscale serve status` to see it again). `tailscale serve` gets
   the TLS certificate, passes WebSockets (the live view) through, and sets the forwarded headers baton needs.

5. **Tell baton about it** in `BATON_HOME/server.json` (default `~/.baton/server.json`), keeping baton on `127.0.0.1`.
   Replace the address with the exact `https://…ts.net` address printed above (no trailing slash or path):

   ```json
   {
     "host": "127.0.0.1",
     "port": 4700,
     "trustedProxies": ["127.0.0.1"],
     "publicUrl": "https://box.tailnet-name.ts.net"
   }
   ```

   Leave the file's other fields as they are. With `127.0.0.1`, people on your local network can't open baton directly
   any more. If they should, keep the `host` you had. These fields are not in the web UI, so nobody who is signed in
   can change them.

6. **Restart baton** so it reads `server.json`:

   ```sh
   systemctl --user restart baton
   ```

   If you run `baton serve` in a terminal instead of as a [systemd service](server-setup.md), stop it (`Ctrl+C`) and
   start `baton serve` again.

7. **Check that it works:** on the other computer (with Tailscale connected), open
   `https://box.tailnet-name.ts.net` in a browser. The address bar shows a lock, signing in works, and opening a live
   view works. In **Events**, `login.ok` must show the other computer's Tailscale address (`100.x.x.x`, or an
   IPv6 one that starts with `fd7a:115c:a1e0:`), not `127.0.0.1`.

8. **Undo it:** turn off the Tailscale proxy, remove `trustedProxies` and `publicUrl` from `~/.baton/server.json`
   (`host` goes back to what it was), and restart baton:

   ```sh
   sudo tailscale serve --https=443 off
   # or, to clear every Tailscale Serve rule on this machine:
   sudo tailscale serve reset
   ```

Baton treats Tailscale devices as coming from outside (see [What baton does](#what-baton-does)). Don't use
`tailscale funnel` unless you mean to put baton on the public internet: Funnel makes the sign-in page reachable by
anyone with the address, even without Tailscale.

## Behind Caddy

For `baton.example.com`, with Caddy on the same machine as baton.

1. Point the name's DNS record at the machine, and let ports 80 and 443 (Caddy's, not baton's) reach it.
2. Keep baton on `127.0.0.1` and add `trustedProxies` and `publicUrl` to `BATON_HOME/server.json`
   (`~/.baton/server.json`). These are not in the web UI, so that nobody who is signed in can change them.

   ```json
   {
     "host": "127.0.0.1",
     "port": 4700,
     "trustedProxies": ["127.0.0.1"],
     "publicUrl": "https://baton.example.com"
   }
   ```

3. Restart `baton serve`, **then** start Caddy with this `Caddyfile`:

   ```caddyfile
   baton.example.com {
   	reverse_proxy 127.0.0.1:4700
   }
   ```

That is all: Caddy gets the certificate, passes WebSockets (the live view) through, and sets `X-Forwarded-For`,
`X-Forwarded-Proto` and `X-Forwarded-Host` itself, discarding what a visitor sends.

Check it from another computer off your network: the address bar shows a lock, and signing in works. In Events,
`login.ok` must show its public address, not `127.0.0.1`.

### Other services and proxies

Any other tunnel service or reverse proxy works with baton if it provides all four of these:

- **HTTPS.** Baton refuses requests from outside the local network unless they arrive over https.
- **WebSockets.** The live view uses WebSockets, so the proxy must pass WebSocket upgrades through.
- **Forwarded headers.** The proxy must **set** `X-Forwarded-For` (adding the caller's address at the end),
  `X-Forwarded-Proto` (`https`) and `X-Forwarded-Host` (or pass `Host` on unchanged). A proxy that passes a visitor's
  own `X-Forwarded-For` on without adding to it lets anyone claim to be on your network. A proxy that sends none of
  them makes every visitor look like the proxy itself, which is on your network.
- **One fixed name.** One stable `https://` address to put in `publicUrl` (not a random address that changes on every
  restart).

What `server.json` needs:

- **`trustedProxies`**: exact IP addresses or CIDR ranges (`127.0.0.1`, `10.0.0.0/8`, `fd00::/8`), never hostnames.
  List only the proxies that connect to baton: whoever is in `trustedProxies` can claim to be any address. With
  several proxies in a row, list each of them; baton takes the last address in `X-Forwarded-For` that isn't one. It
  takes the last `X-Forwarded-Proto` and `X-Forwarded-Host`, so the nearest proxy has to pass on what the first one
  saw.
- **`publicUrl`**: an `https://` origin with only scheme, hostname and optional port (for example
  `https://baton.example.com` — no path like `/baton`, no query string, no username). Baton answers outside requests
  only for that exact host and port, and uses it as the base for takeover links and channel messages.
- **Containers:** in a container, the address baton sees for a proxy on the host is the container network's (such as
  `172.17.0.1`): that is what goes in `trustedProxies`. A published port doesn't show who is calling, so publish it on
  `127.0.0.1` only, with the proxy on the host.

## Who can read the traffic

Baton shows live browser screens and handles sign-ins and cookies, so check where https ends before choosing a
service:

- **HTTPS ends on the service's servers** (for example, **Cloudflare Tunnel** ends TLS at Cloudflare's edge and opens
  a second encrypted connection to your machine): the service can read everything passing through it — live-view
  screens, passwords typed into the browser, and cookies.
- **HTTPS ends on your machine** (for example, **Tailscale Serve**, **Tailscale Funnel**, or a reverse proxy you run
  yourself such as **Caddy**): the relay or network only sees encrypted traffic and cannot read what is inside. With
  Tailscale Serve, traffic is end-to-end encrypted with WireGuard between your devices and TLS ends on `tailscaled` on
  your machine. With Tailscale Funnel, Tailscale's relay forwards encrypted TCP to your machine without decrypting it,
  but Funnel still exposes baton's sign-in page to the whole public internet — use it only on purpose.

## What baton does

| Who | How they're let in | Signed out after | API tokens |
|---|---|---|---|
| The baton machine's local socket | as before | the settings | always |
| This machine and the local network (`127/8`, `10/8`, `172.16/12`, `192.168/16`, `::1`) | http or https | 30 days unused, 90 in all | with `remoteApi` |
| Anywhere else | only through a trusted proxy, over https, for `publicUrl` | 7 days unused, 30 in all | with `remoteApi` and `remoteApiFromInternet` |

- **Names.** Baton answers to IP addresses, `localhost`, the machine's own name (also with `.local`) and
  `publicUrl`'s name, nothing else: otherwise a web page elsewhere could point its own name at your baton. If you use
  another name on your network, set it as `publicUrl` (`http://nas.lan:4700` is allowed there; people from outside
  still need https).
- **Sessions** end after `sessionIdleDays` without use and `sessionMaxDays` after signing in
  ([settings.md](settings.md)). API tokens don't end: revoke them.
- **Cookies** over https are `Secure` with the `__Host-` prefix.
- **Sign-in limits** (not on the local socket): after 5 wrong passwords from an address (an IPv6 /64) or for a name,
  a wait that doubles from 30 seconds up to 15 minutes, during which the password isn't checked (`429`). At most 4
  passwords are checked at once. One address can't keep a name waiting, tries from outside never make the local
  network wait, and an address that has signed in as a user before doesn't wait for what others do to that name.
  Someone using very many addresses can still keep a new address outside waiting for a name; sign in from the local
  network then. The counts are kept in memory only.
- **Takeover links** ([links.md](links.md)) work wherever the web UI does, over https from outside, with or without
  `remoteApi`. Set `publicUrl`, so that their addresses are ones people can open. Wrong links are limited per address,
  apart from wrong passwords, and with the same waits.
- **Events** `login.ok` and `login.failed` (at most one per address a minute) show who tried, from where.

Use long passwords. There is no second factor, so a proxy that asks for its own sign-in first is a sensible addition
on the public internet.
