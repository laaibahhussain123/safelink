import { NextResponse } from "next/server";
import {
  clean,
  explainDbError,
  getHousehold,
  getOrRecoverProfile,
  readProfile,
  saveProfile,
} from "@/app/lib/residentProfile";
import { getRequestUser, jsonError } from "@/app/lib/supabaseServer";

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

function failure(error: unknown) {
  const status = (error as { status?: number })?.status ?? 500;
  console.error("RESIDENT PROFILE ERROR:", error);
  return jsonError(status === 500 ? `Could not save profile: ${explainDbError(error)}` : explainDbError(error), status);
}

export async function GET(req: Request) {
  const user = await getRequestUser(req);
  if (!user) return jsonError("Your session expired. Please log in again.", 401);

  try {
    const profile = await getOrRecoverProfile(user);

    if (!profile) {
      return NextResponse.json(
        {
          profile: null,
          needsSetup: true,
          email: user.email,
          error: "No household node is linked to this account yet.",
        },
        { headers: NO_STORE }
      );
    }

    const household = await getHousehold(profile.node_id);

    return NextResponse.json(
      {
        profile: {
          ...profile,
          email: user.email,
          node_number: household?.node_number ?? null,
          latitude: household?.latitude ?? null,
          longitude: household?.longitude ?? null,
        },
      },
      { headers: NO_STORE }
    );
  } catch (error) {
    console.error("RESIDENT PROFILE LOAD ERROR:", error);
    return jsonError(`Could not load profile: ${explainDbError(error)}`, 500);
  }
}

/** Create or update the profile. `nodeId` is required only when no profile exists yet. */
async function upsertFromRequest(req: Request) {
  const user = await getRequestUser(req);
  if (!user) return jsonError("Your session expired. Please log in again.", 401);

  const body = await req.json().catch(() => ({}));

  try {
    const existing = await readProfile(user.id);
    const nodeId = clean(body.nodeId) || existing?.node_id || "";

    if (!nodeId) {
      return jsonError(
        "Choose your household node first — use “Use my GPS location” or pick your node from the list.",
        400
      );
    }

    const optional = (key: string) => (typeof body[key] === "string" ? clean(body[key]) : undefined);

    const { profile, household } = await saveProfile(
      user,
      {
        nodeId,
        fullName: optional("fullName"),
        phoneNumber: optional("phoneNumber"),
        emergencyContactName: optional("emergencyContactName"),
        emergencyContactPhone: optional("emergencyContactPhone"),
      },
      existing
    );

    return NextResponse.json({
      ok: true,
      profile: { ...profile, node_number: household.node_number ?? null },
    });
  } catch (error) {
    return failure(error);
  }
}

export const POST = upsertFromRequest;
export const PATCH = upsertFromRequest;
