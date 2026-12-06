import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  type RenderHookOptions,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, type ReactNode } from "react";
import { afterEach } from "vitest";

afterEach(() => {
  cleanup();
});

export function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

export function createQueryWrapper(queryClient: QueryClient = createTestQueryClient()) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
}

export function renderHookWithQuery<Result, Props>(
  renderFn: (initialProps: Props) => Result,
  options?: Omit<RenderHookOptions<Props>, "wrapper"> & { queryClient?: QueryClient },
) {
  const queryClient = options?.queryClient ?? createTestQueryClient();
  const wrapper = createQueryWrapper(queryClient);
  const hook = renderHook(renderFn, { ...options, wrapper });
  return { ...hook, queryClient };
}

export { act, cleanup, render, screen, userEvent, waitFor };
