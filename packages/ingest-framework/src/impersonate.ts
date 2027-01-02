/**
 * A fetch that presents a real browser's TLS and HTTP fingerprint through
 * `impit`, for the upstreams that serve a bot-mitigation challenge to Node's
 * own fingerprint (Open Charge Map behind Cloudflare). It only sends: the egress
 * guard it is given to ({@link withConnection}) checks every address, follows
 * redirects, and limits time and size as it does for any other client.
 */

/** What the fetch needs of an impersonating client; `impit`'s `Impit` satisfies it. */
export interface ImpersonationClient {
  fetch(
    resource: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
      redirect?: "manual";
    },
  ): Promise<{ status: number; headers: Headers; body: ReadableStream<Uint8Array> | null }>;
}

let shared: Promise<ImpersonationClient> | undefined;

/** One shared client: it owns a connection pool, so it is built once, on first use. */
function defaultClient(): Promise<ImpersonationClient> {
  shared ??= import("impit").then(
    ({ Impit }) => new Impit({ browser: "chrome", timeout: 30_000 }) as ImpersonationClient,
  );
  return shared;
}

/** The statuses whose answers have no body: a `Response` may not be given one. */
const BODILESS = new Set([204, 205, 304]);

/** One exchange through `client`, by default the shared `impit`. It checks nothing and follows no redirect. */
export function impersonatingFetch(client?: ImpersonationClient): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(new Headers(init?.headers));
    // The client sends text only: a form becomes its encoding, as fetch
    // sends it; any other body would go out empty, so it is refused.
    let body: string | undefined;
    if (typeof init?.body === "string") body = init.body;
    else if (init?.body instanceof URLSearchParams) {
      body = init.body.toString();
      headers["content-type"] ??= "application/x-www-form-urlencoded;charset=UTF-8";
    } else if (init?.body !== undefined && init.body !== null) {
      throw new Error("an impersonated request carries a text or form body only");
    }
    const answer = await (client ?? (await defaultClient())).fetch(
      input instanceof Request ? input.url : String(input),
      {
        method: init?.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(init?.signal ? { signal: init.signal } : {}),
        redirect: "manual",
      },
    );
    const { status } = answer;
    const bodiless = BODILESS.has(status);
    if (bodiless) void answer.body?.cancel().catch(() => {});
    return new Response(bodiless ? null : answer.body, { status, headers: answer.headers });
  }) as typeof fetch;
}
