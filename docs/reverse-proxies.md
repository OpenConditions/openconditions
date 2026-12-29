# Running behind reverse proxies

If everyone behind a CDN shares one rate limit, the service may be counting requests against the CDN’s address. Configure each service to trust only the proxies that handle its traffic. Anyone can send an `X-Forwarded-For` header.

## Protect remote reads from OpenMapX

You can give OpenMapX access to a private HTTPS endpoint while keeping the ingest port off the client network. Use a dedicated hostname with a certificate trusted by the OpenMapX API. Allow only the read paths and GET operations you intend to share. Keep operator requests, contributions, metrics and federation on separate routes.

1. Generate a separate bearer token for this OpenMapX installation. Store it in the proxy’s secret store. Never use `OPENCONDITIONS_OPERATOR_TOKEN` here. That token grants access to restricted records.
2. Require the token on each request, before any cache lookup. Return HTTP 401 or 403 for a missing or incorrect token. Disable redirects, interactive sign-in, request header logging and shared caching on this route.
3. After successful authentication, remove the `Authorization` header before forwarding to ingest. For example, in the authenticated Nginx location use `proxy_set_header Authorization "";`. This directive only removes the header. Configure authentication separately. Keep the forwarding headers and rate limits described below.
4. Save the same proxy token in **Admin → Settings → Remote extension operations** on a compatible OpenMapX host. Keep it out of the endpoint URL, JSON declaration and extension settings. Review the destination, addresses, paths and purposes before granting access.

Check that direct access to ingest is blocked from the OpenMapX network. Requests to the proxy without a token and with an incorrect token should both fail. With the correct token, check that `/sources` reports `"scope": "public"`. It can list metadata for sources marked `restricted`. Check that their observations are absent from public reads. Forwarding a bearer token directly to ingest cannot enforce this policy. Ingest rejects an unknown bearer when an operator token is configured and serves public reads when none is configured.

To rotate the token, configure the replacement at the proxy, replace it in OpenMapX, review the new approvals and remove the old token at the proxy. Revoke a compromised token at the proxy immediately.

## What each service trusts

| Service           | Setting                                          | Default                                                          |
| ----------------- | ------------------------------------------------ | ---------------------------------------------------------------- |
| Ingest            | `TRUST_PROXY_CIDRS`: the proxy that connects     | Loopback, link-local and private ranges, for that one proxy only |
| Ingest            | `TRUST_PROXY_CHAIN_CIDRS`: the proxies before it | None, so one proxy hop is accepted                               |
| Contributions API | `OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES`   | None                                                             |
| Federation        | `OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES`      | None                                                             |

Use comma-separated IPv4 or IPv6 addresses or subnets. Only `TRUST_PROXY_CIDRS` also accepts `loopback`, `linklocal` and `uniquelocal`. In the contributions and federation lists include every proxy, even the one connecting to the service.

Both ingest roles validate `TRUST_PROXY_CHAIN_CIDRS` at startup, though only primary ingest serves the public API. This setting and `OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES` reject hostnames, hop counts and any combination of ranges that covers all IPv4 or all IPv6 addresses. That includes two complementary `/1` ranges and the IPv4-mapped IPv6 block `::ffff:0:0/96`. A narrower range can still include real clients. For example, `2000::/3` covers much of the public IPv6 Internet. Trust only addresses from which your proxies connect. Federation still accepts universal ranges for compatibility. Avoid them because any sender could then choose its own address.

A service reads the addresses from the nearest proxy outwards and stops at the first one it does not trust. That one is the client. Entries the client added itself come after it and are never read. A connection from an address that is not a trusted proxy counts as that address, whatever its header says.

The default of `TRUST_PROXY_CIDRS` believes any peer with a private address. If other machines or containers can connect to the ingest service directly, set it to the proxy's own address or subnet. The ingest service does not rate limit connections from loopback, so a proxy that reaches it over `127.0.0.1` or `::1` has to limit clients itself.

## One proxy

If your proxy connects from a fixed address on a private container network, name that address in each service. Leave `TRUST_PROXY_CHAIN_CIDRS` empty.

```bash
TRUST_PROXY_CIDRS=172.18.0.2
OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES=172.18.0.2
OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES=172.18.0.2
```

The contributions API uses the resolved client address for direct enrollments and `GET /contrib/reporter/me`. A relay such as OpenMapX’s API sends no user address. Enrollments bearing its [relay token](../services/contributions-api/README.md#behind-a-relay) share a separate allowance even behind a trusted proxy.

Ingest and direct enrollment count individual IPv6 addresses. A client with a rotating address can therefore receive more than one allowance. If you need a per-network limit, enforce it at the proxy too. Reporter reads and anonymous federation reads already group IPv6 clients by /64.

## A CDN or another proxy in front

Take the chain client → CDN → reverse proxy → service, with the reverse proxy at `172.18.0.2` and the CDN connecting from `198.51.100.0/24` and `2001:db8:cd::/48`. These are documentation addresses, so replace them with yours. Without further configuration the ingest service sees the CDN's address, and all clients behind it share one limit. There are two ways to fix this.

### Name the chain in the services

Have the reverse proxy append the address that connected to it. For ordinary HTTP forwarding, use the following settings. If federation accepts a client certificate header, use the [mutual TLS setup](#peer-certificates) for that service.

```bash
TRUST_PROXY_CIDRS=172.18.0.2
TRUST_PROXY_CHAIN_CIDRS=198.51.100.0/24,2001:db8:cd::/48
OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES=172.18.0.2,198.51.100.0/24,2001:db8:cd::/48
OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES=172.18.0.2,198.51.100.0/24,2001:db8:cd::/48
```

### Let the reverse proxy resolve the client

Nginx and Caddy can check the chain themselves and forward a single address. Keep the CDN’s ranges on that proxy and configure the services as for [one proxy](#one-proxy). With the Traefik example, name the chain in the services.

### Peer certificates

For [mutual TLS](federation-onboarding.md#mutual-tls), route the federation hostname directly to the verifier or use TCP passthrough. If a CDN terminates the peer’s TLS connection, a proxy behind it sees the CDN’s connection. Resolving the client IP cannot recover the peer’s certificate.

Only the verifier should reach the federation service. Give it a dedicated, stable address and set `OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES` to that address alone. Every listed address can supply the configured certificate header. With an empty list, the service accepts that header from any connection. The verifier must replace any incoming value with its own verdict. Peers still sign their requests.

### Protect the origin

- For hostnames served through the CDN, restrict access to the origin with a firewall rule on the CDN’s ranges or the CDN’s own origin authentication. A direct connection can bypass the CDN’s protection even if the service identifies the client correctly.
- Keep service ports off public interfaces. Restrict access to the proxy, including on the host and container networks.
- A CDN's ranges can be shared by all its customers. An address range alone does not prove that a request passed through your configuration of the CDN.
- Take the ranges from the list the CDN publishes and check it regularly. A missing range makes the clients behind it share one limit. A range the CDN has given up lets its next owner choose client addresses. The services read the settings at start, so restart them after a change.
- Have the CDN append the connecting address to `X-Forwarded-For` or replace the header with that address. The services ignore vendor headers such as `CF-Connecting-IP`. Send bare addresses. Malformed client entries such as `203.0.113.1:50000` and `unknown` stop the lookup and share a fallback allowance. Ingest also includes the immediate socket address in its rate key.

## Proxy configurations

These examples assume a proxy on a private network shared with the standalone Compose services. Route public reads to `ingest:4100`, `/contrib/` to `contributions-api:4200`, and `/peer/` and `/.well-known/openconditions/` to `federation:4300`. Preserve the path and query for signed requests. Keep the archive on its [separate server](federation-onboarding.md#deploying-it). A proxy running on the host uses the corresponding loopback ports instead. Check the actual socket address each service sees, especially across a container bridge.

Put each service’s settings in its own file beside `compose.yaml` (`ingest.env`, `contributions-api.env` or `federation.env`). Recreate the affected containers after editing those files. In the examples below, replace the upstream, domain and CDN ranges for your installation. Use HTTPS on public listeners. For one proxy without a CDN, omit the CDN trust settings.

### Nginx

Nginx passes the header on with the address that connected to it at the end:

```nginx
location / {
    proxy_pass http://ingest:4100;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

To resolve the client in Nginx, add this to the `server` block and send `$remote_addr` alone:

```nginx
set_real_ip_from 198.51.100.0/24;
set_real_ip_from 2001:db8:cd::/48;
real_ip_header X-Forwarded-For;
real_ip_recursive on;

# In the location, instead of $proxy_add_x_forwarded_for:
proxy_set_header X-Forwarded-For $remote_addr;
```

### Caddy

Caddy discards the incoming header unless it comes from a trusted proxy, so name the CDN:

```text
{
	servers {
		trusted_proxies static 198.51.100.0/24 2001:db8:cd::/48
		trusted_proxies_strict
	}
}

maps.example.org {
	reverse_proxy ingest:4100
}
```

To resolve the client in Caddy, forward its result:

```text
reverse_proxy ingest:4100 {
	header_up X-Forwarded-For {client_ip}
}
```

Keep `trusted_proxies_strict`. Without it Caddy reads the header from the left, and behind a CDN that appends to it `{client_ip}` is whatever the client sent.

### Traefik

Traefik also discards the incoming header unless the entry point trusts its sender. In the static configuration:

```yaml
entryPoints:
  websecure:
    address: ":443"
    forwardedHeaders:
      trustedIPs:
        - "198.51.100.0/24"
        - "2001:db8:cd::/48"
```

Leave `forwardedHeaders.insecure` off. It trusts every sender. In the dynamic configuration, attach a router to that entry point. For example, on a dedicated ingest hostname with TLS certificates already configured, use the following route.

```yaml
http:
  routers:
    ingest:
      rule: "Host(`maps.example.org`)"
      entryPoints: [websecure]
      service: ingest
      tls: {}
  services:
    ingest:
      loadBalancer:
        servers:
          - url: "http://ingest:4100"
```

## Event streams

Disable caching and response buffering for both streams at every hop, including the CDN. Both services send `X-Accel-Buffering: no` for Nginx. Keep idle timeouts well above 15 seconds and check for total connection time limits too. Ingest polls about 15 seconds after the previous cycle finishes and sends a ping if nothing changed. Federation normally sends a ping every three seconds. A slow read or a backed-up connection can delay these intervals.

### Public situations

On each successful `GET /stream` open, clear the view for that stream and rebuild it from the current records. `EventSource` normally reconnects automatically. Ingest ignores `Last-Event-ID` because those IDs identify situations. Changes and removals during the gap are not replayed. See the [public reconnection guide](public-stream-reconnect.md#lifecycle-evidence-and-current-consumer-contract).

### Authenticated subscriptions

Keep the records you have. Save the epoch from the opening `journal` event and the last applied `record` or `liveness` event ID (`txid.seq`). Sign a fresh `GET /peer/stream?subscriptionId=<id>&after=<cursor>` on every reconnect. The signed `after` parameter takes precedence over `Last-Event-ID`, which the signature does not cover. Without either, the server uses the subscription’s stored cursor.

Check the opening `journal` event before applying updates. For the same epoch and cursor, apply only subsequent entries. If the epoch changes or the event reports `cursorAhead`, reset the cursor to `0.0`, read from the beginning of the new history and reconcile your copies with the publisher as described in the [federation protocol](federation-protocol.md#the-event-stream).

## Check your setup

Send a request with a forged address through the public name, then read the ingest log:

```bash
curl -s -o /dev/null -H 'X-Forwarded-For: 192.0.2.1' 'https://maps.example.org/situations?limit=1'
```

The `remoteAddress` of the `incoming request` line must be your own public address. If it is the CDN's or the proxy's, a hop is missing from the settings. If it is `192.0.2.1`, a proxy or a setting trusts too much.

The contributions API also logs a warning, at most every ten minutes, when it ignores the header of an enrollment. That means either a proxy its setting does not name or a client that sent the header itself. The service cannot tell the two apart, so compare the connection with your proxies.

Check that the public stream sends the first records or a ping promptly, then continues to send updates or pings.

```bash
curl -N https://maps.example.org/stream
```

In a test environment, force a timeout, add a record while disconnected, then reconnect through the normal listener. Check that the public snapshot includes both the unchanged and new records. On a signed peer stream with a matching subscription, resume from the last applied ID and check that only the new entry arrives.

Both streams passed this check locally through Nginx 1.31.8, Caddy 2.11.9 and Traefik 3.8.0. An outer Nginx stood in for the CDN, appended the connecting address and forwarded responses without buffering. After reconnecting, all six streams stayed open for 65 idle seconds and delivered the next update. Repeat the test through your CDN to check its buffering and timeout policies.
