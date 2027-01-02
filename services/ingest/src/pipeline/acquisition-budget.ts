/**
 * One poll's cumulative wire budget, shared by every role and fan-out request.
 * `metered` goes to the egress guard, which lays it over whichever client sends.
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
  const bounded = async (send: typeof fetch, ...[input, init]: Parameters<typeof fetch>) => {
    check();
    if (++requests > limits.requests) fail("acquisition request budget exceeded");
    const signal = init?.signal
      ? AbortSignal.any([controller.signal, init.signal])
      : controller.signal;
    const response = await send(input, { ...init, signal });
    if (controller.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw controller.signal.reason;
    }
    if (!response.body) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(target) {
        try {
          check();
          const next = await reader.read();
          if (next.done) {
            target.close();
            return;
          }
          bytes += next.value.byteLength;
          if (bytes > limits.bytes) fail("acquisition byte budget exceeded");
          if (progress)
            await progress(bytes).catch((error) => {
              controller.abort(error);
              throw error;
            });
          check();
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
      (send: typeof fetch): typeof fetch =>
      (input, init) =>
        bounded(send, input, init),
    signal: controller.signal,
    check,
    close() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", cancel);
    },
  };
}
