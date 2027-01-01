---
title: Put the API behind a reverse proxy
description: Route public traffic over HTTPS, preserve client addresses for rate limits and keep private reads and peer certificates separate.
---

# Put the API behind a reverse proxy

Serve HTTPS at the proxy and keep the service ports off public interfaces. Restrict access to the proxy on the host and container networks too. Anyone can send `X-Forwarded-For`. Trust it only from the proxies that handle your traffic.

For the [Compose deployment](compose.md), use the following upstream addresses on a private network shared with the proxy. A proxy on the host uses the corresponding loopback ports. Check which socket address each service actually sees, especially across a container bridge.

| Requests                                    | Destination                                                         |
| ------------------------------------------- | ------------------------------------------------------------------- |
| [Public reads](api.md)                      | `ingest:4100`                                                       |
| `/contrib/`                                 | `contributions-api:4200`                                            |
| `/peer/` and `/.well-known/openconditions/` | `federation:4300`. Preserve the path and query for signed requests. |
| [Archive files](archive.md#serve-the-files) | A separate static server.                                           |

Keep [metrics](monitoring.md) private. For a restricted OpenMapX endpoint, [authenticate at the proxy](#protect-remote-reads-from-openmapx). For a [peer certificate](#peer-certificates), choose where to verify it before setting the trusted addresses.

## One proxy

If the proxy connects from `172.18.0.2` on your private network, set the following values. Substitute your proxy's address. Leave `TRUST_PROXY_CHAIN_CIDRS` empty.

```bash
TRUST_PROXY_CIDRS=172.18.0.2
OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES=172.18.0.2
OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES=172.18.0.2
```

For Compose, put each setting in the corresponding service file, `ingest.env`, `contributions-api.env` or `federation.env`. Recreate the affected containers. [Configure forwarding](#proxy-configurations) and [check the client address](#check-your-setup).

Ingest uses the resolved client address for its [limits](configuration.md#http-access). A proxy on the same host connects from `127.0.0.1`, `::1` or the address of a container bridge. Name that address too, or all its clients share one limit.

The contributions API uses the resolved client address for direct enrollments and `GET /contrib/reporter/me`. A relay such as OpenMapX’s API sends no user address. Enrollments bearing its [relay token](contributions.md#behind-a-relay) share a separate allowance even behind a trusted proxy.

Every service counts an IPv6 client by its /64 network, since one host can usually use any address in it.

OpenMapX’s API reads local data with the [operator token](configuration.md#http-access) and sends no user address. The token bypasses the public HTTP allowance. Clients making interactive searches from one server still share its publisher request budget. If OpenMapX’s own proxy also publishes ingest to clients, set `TRUST_PROXY_CIDRS` to that proxy’s address. Name a whole container network only if nothing but the proxy can connect from it.

## What each service trusts

| Service           | Setting                                             | Default                            |
| ----------------- | --------------------------------------------------- | ---------------------------------- |
| Ingest            | `TRUST_PROXY_CIDRS` for the proxy that connects     | None                               |
| Ingest            | `TRUST_PROXY_CHAIN_CIDRS` for the proxies before it | None, so one proxy hop is accepted |
| Contributions API | `OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES`      | None                               |
| Federation        | `OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES`         | None                               |

Use comma-separated IPv4 or IPv6 addresses or subnets. Only `TRUST_PROXY_CIDRS` also accepts `loopback`, `linklocal` and `uniquelocal`. In the contributions and federation lists include every proxy, even the one connecting to the service.

A service reads addresses from the nearest proxy outwards. It treats the first untrusted address as the client and ignores entries beyond it. If a client connects directly from an untrusted address, its headers have no effect.

Both ingest roles validate `TRUST_PROXY_CHAIN_CIDRS` at startup. This setting and `OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES` reject hostnames, hop counts and combinations that cover all IPv4 or all IPv6 addresses. This includes two complementary `/1` ranges and `::ffff:0:0/96`. Even an accepted range such as `2000::/3` can include real clients. Federation accepts universal ranges, which would let anyone choose their client address. Use only your proxies' addresses.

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

### Protect the origin

- Use the CDN’s origin authentication or restrict the origin firewall to its ranges. A direct connection can bypass the CDN’s protections.
- A CDN's ranges can be shared by all its customers. An address range alone does not prove that a request passed through your configuration of the CDN.
- Take the ranges from the list the CDN publishes and check it regularly. A missing range makes the clients behind it share one limit. A range the CDN has given up lets its next owner choose client addresses. The services read the settings at start, so restart them after a change.
- Have the CDN append the connecting address to `X-Forwarded-For` or replace the header with that address. The services ignore vendor headers such as `CF-Connecting-IP`. Send bare addresses. Malformed client entries such as `203.0.113.1:50000` and `unknown` stop the lookup and share a fallback allowance.

## Peer certificates

For [mutual TLS](federation-onboarding.md#mutual-tls), route the federation hostname directly to the verifier or use TCP passthrough. If a CDN terminates the peer’s TLS connection, a proxy behind it sees the CDN’s connection. Resolving the client IP cannot recover the peer’s certificate.

Only the verifier should reach the federation service. Give it a dedicated, stable address and set `OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES` to that address alone. Every listed address can supply the configured certificate header. With an empty list, the service accepts that header from any connection. The verifier must replace any incoming value with its own verdict. Peers still sign their requests.

## Protect remote reads from OpenMapX

You can give OpenMapX access to a private HTTPS endpoint while keeping the ingest port off the client network. Use a dedicated hostname with a certificate trusted by the OpenMapX API. Allow only the read paths and GET operations you intend to share. Keep operator requests, contributions, metrics and federation on separate routes.

1. Generate a separate bearer token for this OpenMapX installation. Store it in the proxy’s secret store. Never use `OPENCONDITIONS_OPERATOR_TOKEN` here. That token grants access to restricted records.
2. Require the token on each request, before any cache lookup. Return HTTP 401 or 403 for a missing or incorrect token. Disable redirects, interactive sign-in, request header logging and shared caching on this route.
3. After successful authentication, remove the `Authorization` header before forwarding to ingest. For example, in the authenticated Nginx location use `proxy_set_header Authorization "";`. This directive only removes the header. Configure authentication separately. Keep the [forwarding headers](#proxy-configurations) and [rate limits](#one-proxy) in place.
4. Save the same proxy token in **Admin → Settings → Data use → Remote extension operations** on a compatible [OpenMapX host](openmapx.md). Keep it out of the endpoint URL, JSON declaration and extension settings. Review the destination, addresses, paths and purposes before granting access.

Check that direct access to ingest is blocked from the OpenMapX network. Requests to the proxy without a token and with an incorrect token should both fail. With the correct token, check that `/sources` reports `"scope": "public"`. It can list metadata for sources marked `restricted`. Check that their observations are absent from public reads. Forwarding a bearer token directly to ingest cannot enforce this policy. Ingest rejects an unknown bearer when an operator token is configured and serves public reads when none is configured.

To rotate the token, configure the replacement at the proxy, replace it in OpenMapX, review the new approvals and remove the old token at the proxy. Revoke a compromised token at the proxy immediately.

## Proxy configurations

Replace the upstream, domain and CDN ranges in these examples. They cover forwarding for the read API. Configure TLS on public listeners. For one proxy without a CDN, omit the CDN trust settings.

### Nginx

Append the address that connected to Nginx.

```nginx
location / {
    proxy_pass http://ingest:4100;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

To resolve the client in Nginx, add these real IP settings in the `server` block and change the forwarding directive inside the location.

```nginx
set_real_ip_from 198.51.100.0/24;
set_real_ip_from 2001:db8:cd::/48;
real_ip_header X-Forwarded-For;
real_ip_recursive on;

# In the location, instead of $proxy_add_x_forwarded_for:
proxy_set_header X-Forwarded-For $remote_addr;
```

### Caddy

Name the CDN so Caddy accepts its forwarding header.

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

To resolve the client in Caddy, replace the `reverse_proxy` line with this block.

```text
reverse_proxy ingest:4100 {
	header_up X-Forwarded-For {client_ip}
}
```

Keep `trusted_proxies_strict`. Without it Caddy reads the header from the left, and behind a CDN that appends to it `{client_ip}` is whatever the client sent.

### Traefik

Traefik also discards the incoming header unless the entry point trusts its sender. Add the CDN ranges to the static configuration.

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

On a [public stream](public-stream-reconnect.md), a reconnect starts a new snapshot. Ingest ignores `Last-Event-ID`. On an [authenticated peer stream](federation-protocol.md#the-event-stream), preserve the signed `after` query parameter. Clients use it to resume from their last applied cursor, subject to the journal epoch.

## Check your setup

Ask for the status through the public name with a forged address and the [operator token](configuration.md#http-access). For the operator, ingest adds the address it counts the request for. Its log holds no addresses.

```bash
printf 'Authorization: Bearer %s\n' "${OPENCONDITIONS_OPERATOR_TOKEN:?Set the operator token}" |
  curl -fsS -H @- -H 'X-Forwarded-For: 192.0.2.1' https://maps.example.org/status | jq -r .client
```

Expect your own public address. If it is the address of the CDN or the proxy, a hop is missing from the settings. If it is `192.0.2.1`, a proxy or a setting trusts too much. If it is `null`, the answer is the public one: set the operator token for ingest and check that the proxy passes the `Authorization` header on.

Without the token, look for a warning in the ingest log that an `X-Forwarded-For` was ignored. Ingest writes it at most every ten minutes, when the sender is not in `TRUST_PROXY_CIDRS`.

The contributions API also logs a warning, at most every ten minutes, when it ignores the header of an enrollment. That means either a proxy its setting does not name or a client that sent the header itself. The service cannot tell the two apart, so compare the connection with your proxies.

Check that the public stream sends the first records or a ping promptly, then continues to send updates or pings.

```bash
curl -N https://maps.example.org/stream
```

In a test environment, force a timeout, add a record while disconnected, then reconnect through the normal listener. Check that the public snapshot includes both the unchanged and new records. On a signed peer stream with a matching subscription, resume from the last applied ID and check that only the new entry arrives.
