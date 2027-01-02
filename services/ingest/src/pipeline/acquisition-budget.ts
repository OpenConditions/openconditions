/**
 * One poll's cumulative wire budget, shared by every role and fan-out request.
 * `metered` goes to the egress guard, which lays it over whichever client sends. A request
 * the guard keeps once it let it go is refused where the budget is used up, and from there
 * on only counted: until it goes, `signal` ends it as its caller's.
 */
export function acquisitionBudget(
  limits: { requests: number; bytes: number; deadlineSec: number },
  parent?: AbortSignal,
  progress?: (bytes: number) => Promise<void>,
) {
  const controller = new AbortController();
  let requests = 0;
  let bytes = 0;
  const cancel = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", cancel, { once: true });
  if (parent?.aborted) cancel();
  const timer = setTimeout(
    () => controller.abort(new Error("acquisition deadline exceeded")),
    limits.deadlineSec * 1000,
  );
  timer.unref();
  const check = () => controller.signal.throwIfAborted();
  const fail = (message: string): never => {
    controller.abort(new Error(message));
    throw controller.signal.reason;
  };
  const count = async (received: number) => {
    bytes += received;
    if (bytes > limits.bytes) fail("acquisition byte budget exceeded");
    if (progress)
      await progress(bytes).catch((error) => {
        controller.abort(error);
        throw error;
      });
    check();
  };
  const bounded = async (
    send: typeof fetch,
    kept: boolean,
    ...[input, init]: Parameters<typeof fetch>
  ) => {
    check();
    if (++requests > limits.requests) fail("acquisition request budget exceeded");
    const own = init?.signal;
    const ends = own ? AbortSignal.any([controller.signal, own]) : controller.signal;
    const response = await send(input, kept ? init : { ...init, signal: ends });
    if (!kept && controller.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw controller.signal.reason;
    }
    if (!response.body) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(target) {
        try {
          if (!kept) check();
          const next = await reader.read();
          if (next.done) {
            target.close();
            return;
          }
          const counted = count(next.value.byteLength);
          // Over the budget, the work has ended: nothing else is asked or read.
          await (kept ? counted.catch(() => {}) : counted);
          target.enqueue(next.value);
        } catch (error) {
          await reader.cancel(error).catch(() => {});
          target.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  return {
    metered:
      (send: typeof fetch, kept = false): typeof fetch =>
      (input, init) =>
        bounded(send, kept, input, init),
    signal: controller.signal,
    check,
    close() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", cancel);
    },
  };
}
