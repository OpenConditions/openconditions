# Running behind reverse proxies

The ingest, contributions and federation services limit public requests per client address. Behind a proxy, every connection comes from the proxy, and the client's address is in the `X-Forwarded-For` header. Anyone can send that header, so each service believes it only from the proxies you name. This guide says what to name, and gives configurations for Nginx, Caddy and Traefik, alone or behind a CDN.

## What each service trusts

| Service           | Setting                                          | Default                                                          |
| ----------------- | ------------------------------------------------ | ---------------------------------------------------------------- |
| Ingest            | `TRUST_PROXY_CIDRS`: the proxy that connects     | Loopback, link-local and private ranges, for that one proxy only |
| Ingest            | `TRUST_PROXY_CHAIN_CIDRS`: the proxies before it | None, so one proxy hop is accepted                               |
| Contributions API | `OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES`   | None                                                             |
| Federation        | `OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES`      | None                                                             |

Except `TRUST_PROXY_CIDRS`, which also takes the names `loopback`, `linklocal` and `uniquelocal`, the settings take comma-separated addresses and subnets, IPv4 or IPv6. The contributions and federation lists name every proxy of the chain, the one that connects included. A number of hops or a host name stops the start. So does a subnet with a zero prefix (`0.0.0.0/0`) in the chain and contributions settings.

A service reads the addresses from the nearest proxy outwards and stops at the first one it does not trust. That one is the client. Entries the client added itself come after it and are never read. A connection from an address that is not a trusted proxy counts as that address, whatever its header says.

The default of `TRUST_PROXY_CIDRS` believes any peer with a private address. If other machines or containers can connect to the ingest service directly, set it to the proxy's own address or subnet. The ingest service does not rate limit connections from loopback, so a proxy that reaches it over `127.0.0.1` or `::1` has to limit clients itself.

## One proxy

With one Nginx, Caddy or Traefik on a private container network, the ingest service needs no setting. For the other services, name the proxy's address or subnet:

```bash
OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES=172.18.0.2
OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES=172.18.0.2
```

A relay such as OpenMapX's API is not a proxy in this sense. It sends no user's address and uses a [relay token](../services/contributions-api/README.md#behind-a-relay) instead.

## A CDN or another proxy in front

Take the chain client → CDN → reverse proxy → service, with the reverse proxy at `172.18.0.2` and the CDN connecting from `198.51.100.0/24` and `2001:db8:cd::/48`. These are documentation addresses, so replace them with yours. Without further configuration the ingest service sees the CDN's address, and all clients behind it share one limit. There are two ways to fix this.

**Name the chain in the services.** The reverse proxy passes the header on, and the services check it:

```bash
TRUST_PROXY_CIDRS=172.18.0.2
TRUST_PROXY_CHAIN_CIDRS=198.51.100.0/24,2001:db8:cd::/48
OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES=172.18.0.2,198.51.100.0/24,2001:db8:cd::/48
OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES=172.18.0.2,198.51.100.0/24,2001:db8:cd::/48
```

**Let the reverse proxy resolve the client.** Nginx and Caddy can check the chain themselves and forward a single address. The CDN's ranges are then kept in one place, and the services are configured as for [one proxy](#one-proxy). Traefik needs the first way.

The federation service can also take a client certificate's fingerprint from a proxy, and accepts that header from every address in its list. If you use [mutual TLS](federation-onboarding.md#mutual-tls), choose the second way and name only the proxy that verifies the certificate.

### Protect the origin

- Let only the CDN reach the reverse proxy, with a firewall rule on its ranges or the CDN's own origin authentication. The settings above keep a client that skips the CDN from forging its address, but not from bypassing the CDN's protection.
- Do not publish the services' own ports. Only the reverse proxy should reach them.
- A CDN's ranges can be shared by all its customers. An address range alone does not prove that a request passed through your configuration of the CDN.
- Take the ranges from the list the CDN publishes and check it regularly. A missing range makes the clients behind it share one limit. A range the CDN has given up lets its next owner choose client addresses. The services read the settings at start, so restart them after a change.
- The CDN has to add the address that connected to it at the end of `X-Forwarded-For`, or replace the header. The services do not read vendor headers such as `CF-Connecting-IP`. An entry with a port, such as `203.0.113.1:50000`, is not an address: its text counts as the client, so a new connection gets a new limit. Have that proxy send the address alone.

## Proxy configurations

The examples forward to the ingest service at `openconditions-ingest:4100` and leave out TLS. The contributions API (`/contrib/`, port 4200) and the federation service (port 4300) take the same options.

### Nginx

Nginx passes the header on with the address that connected to it at the end:

```nginx
location / {
    proxy_pass http://openconditions-ingest:4100;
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
	reverse_proxy openconditions-ingest:4100
}
```

To resolve the client in Caddy, forward its result:

```text
reverse_proxy openconditions-ingest:4100 {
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

Do not set `forwardedHeaders.insecure`, which trusts every sender.

## Event streams

`GET /stream` of the ingest service and `GET /peer/stream` of the federation service stay open. They send `X-Accel-Buffering: no`, which turns Nginx's buffering off for them, and a ping when there is nothing new, about every 15 seconds on `/stream`. The configurations above need no extra option for them.

Keep every idle timeout of the chain well above 15 seconds; Nginx's `proxy_read_timeout` is 60 seconds by default. A CDN can also buffer responses or limit how long one lasts, so check yours. When a proxy closes the stream, an `EventSource` client connects again and gets the current records again, so it has to clear its view when the connection opens. See the [reconnection guide](public-stream-reconnect.md#lifecycle-evidence-and-current-consumer-contract).

## Check your setup

Send a request with a forged address through the public name, then read the ingest log:

```bash
curl -s -o /dev/null -H 'X-Forwarded-For: 192.0.2.1' 'https://maps.example.org/situations?limit=1'
```

The `remoteAddress` of the `incoming request` line must be your own public address. If it is the CDN's or the proxy's, a hop is missing from the settings. If it is `192.0.2.1`, a proxy or a setting trusts too much.

The contributions API also logs a warning, at most every ten minutes, when it ignores the header of an enrollment. That means either a proxy its setting does not name or a client that sent the header itself. The service cannot tell the two apart, so compare the connection with your proxies.

To check the stream, the first records or a ping must arrive at once, and pings must follow:

```bash
curl -N https://maps.example.org/stream
```
