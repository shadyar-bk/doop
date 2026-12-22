# Put Doop behind nginx

The [example](nginx.conf) assumes one HTTPS proxy on the same host as Doop. Managed edges and
direct installs can keep their existing setup. Doop trusts one proxy hop. Restrict the upstream
to loopback (for Compose, replace the published port with `127.0.0.1:4400:4400`) and verify it
is unreachable from outside. Do not put this example behind another forwarding proxy.

1. Set `BETTER_AUTH_URL=https://doop.example.com` and replace the example domain throughout.
   Include the file inside nginx's `http` block and point the TLS directives at your managed
   certificate and key. Use a dedicated listener or configure host rejection on its default server.
2. For `https://doop.example.com:8443`, listen on `8443 ssl`, keep the bare `server_name` and
   replace both default-port map entries with `doop.example.com:8443 doop.example.com:8443;`.
   Use that exact public origin in Doop. The map rejects unexpected Host values and preserves
   the external port. Forwarded client and scheme headers are replaced at this boundary.
3. Run `nginx -t` before reloading. Keep all `proxy_set_header` directives together. Adding one
   to a location can stop that location inheriting the others. Leave shared caching and upstream
   retries off for discovery, authenticated requests and tool calls. Remove managed-edge
   `AUTH_IP_HEADERS` overrides unless nginx overwrites each trusted header itself.

## Connection and upload limits

- Only `/ws` forwards the WebSocket upgrade. The one-hour read timeout measures silence from
  upstream. It permits long editing pauses and can also retain idle sockets longer.
- Home uses `/api/me/events`. Buffering is off there so the initial retry directive, 25-second
  heartbeats and list updates reach the browser promptly. Ordinary JSON replies keep buffering.
- nginx's default request limit is 1 MiB. The raw canvas asset route allows up to 100 MiB here.
  Doop still applies its own limits (25 MiB Free, 100 MiB Pro, 5 MiB for captured CSS).
  Set separate finite limits where needed for large imports, MCP request bodies or frame edits.
  Doop's shared JSON parser accepts up to 10 MiB. Account for encoded body overhead and
  available temporary disk space.

## Verify on a disposable site

- Check `/healthz` and both `/.well-known/oauth-protected-resource` and
  `/.well-known/oauth-protected-resource/mcp`. Each resource must equal the public origin plus
  `/mcp`. Verify the authorization server origin, a test OAuth redirect and a read-only MCP call.
- Open one canvas in two signed-in sessions. Check for HTTP/1.1 status 101 on `/ws`, then move
  cursors both ways after over a minute of silence. Confirm neither session reconnected.
- In Home check for immediate `retry: 5000`, two `: ping` comments and a list refresh when a second
  account shares a canvas. Close the tab and check that the upstream stream closes.
- Upload a valid image over 1 MiB but within the account limit. A request above the proxy limit
  should return 413. Record only statuses and timings. Keep cookies and authorization data private.
