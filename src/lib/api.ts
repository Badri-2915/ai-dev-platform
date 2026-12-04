import { NextResponse } from "next/server";

/** Standard JSON error response used by every API route. */
export function jsonError(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

/**
 * Reads a JSON body without throwing. Returns null when the body is
 * missing or is not valid JSON, so the caller can answer 400.
 */
export async function readJson<T = Record<string, unknown>>(
  req: Request
): Promise<T | null> {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? (body as T) : null;
  } catch {
    return null;
  }
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Statuses during which an ingestion job is running for a repository. */
export const IN_PROGRESS_STATUSES = ["pending", "cloning", "indexing"];

/**
 * A job that has not updated its repository row for this long is treated
 * as dead (for example the server restarted mid-ingestion), so the user
 * is allowed to start it again.
 */
export const STALE_JOB_MS = 30 * 60 * 1000;
