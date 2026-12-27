import type { z } from "zod";
import type { ValidationIssue } from "./build.js";

export const issuesOf = (error: z.ZodError): ValidationIssue[] =>
  error.issues.map((i) => ({
    path: i.path.map((p) => (typeof p === "symbol" ? String(p) : p)),
    code: i.code,
    message: i.message,
  }));
