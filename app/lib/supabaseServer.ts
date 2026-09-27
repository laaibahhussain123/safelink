import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

let client: SupabaseClient | null = null;

/** Shared server-side Supabase client (service-role key). Never import this in client components. */
export function getServerSupabase() {
  if (!client) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!url || !key) {
      throw new Error(
        "Supabase is not configured: set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local"
      );
    }

    client = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  return client;
}

/** Turns any thrown value / Supabase error into a readable message. */
export function errorMessage(error: unknown) {
  if (!error) return "Unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;

  const maybe = error as { message?: string; details?: string; hint?: string };
  const message = maybe.message ?? "";
  // Network failures put a whole stack trace into `details`; keep only the useful cause line.
  const cause = (maybe.details ?? "").match(/Caused by: ([^\n]+)/)?.[1];
  const details =
    cause ?? ((maybe.details ?? "").includes("\n") ? "" : maybe.details ?? "");
  const text = [message, details && details !== message ? details : "", maybe.hint]
    .filter(Boolean)
    .join(" — ");
  return (text || "Unknown error").slice(0, 300);
}

export function jsonError(message: string, status = 500) {
  return NextResponse.json(
    { error: message },
    { status, headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}

function bearerToken(req: Request) {
  const header = req.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

export async function getRequestUser(req: Request): Promise<User | null> {
  const token = bearerToken(req);
  if (!token) return null;

  const { data, error } = await getServerSupabase().auth.getUser(token);
  if (error || !data.user) return null;
  return data.user;
}

export function isResidentAccount(user: Pick<User, "user_metadata"> | null | undefined) {
  return user?.user_metadata?.resident_role === "resident";
}

/**
 * Operator-only API guard. Returns a NextResponse to send back when the caller
 * is not allowed, or null when the request may continue.
 */
export async function requireOperator(req: Request) {
  const user = await getRequestUser(req);

  if (!user) {
    return jsonError("Please log in as an operator to use the control desk.", 401);
  }

  if (isResidentAccount(user)) {
    return jsonError(
      "This is a resident account. Log in with an operator account to manage incidents.",
      403
    );
  }

  return null;
}
