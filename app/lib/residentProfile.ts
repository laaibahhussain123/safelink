import type { User } from "@supabase/supabase-js";
import { nearestAreaProfile } from "./simulationProfiles";
import { errorMessage, getServerSupabase } from "./supabaseServer";

export type ResidentProfileRow = {
  user_id: string;
  node_id: string;
  area: string | null;
  full_name: string | null;
  phone_number: string | null;
  emergency_contact_name: string | null;
  emergency_contact_phone: string | null;
  notified_at: string | null;
  created_at?: string | null;
  updated_at?: string | null;
};

export type HouseholdRow = {
  node_id: string;
  node_number?: number | null;
  latitude: number;
  longitude: number;
};

export const clean = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Adds a clear "how to fix" hint when the database schema is older than the code. */
export function explainDbError(error: unknown) {
  const message = errorMessage(error);
  if (/column .* does not exist|could not find the .* column|schema cache/i.test(message)) {
    return `${message} — the database is missing a column. Run database/repair.sql in the Supabase SQL Editor (see README).`;
  }
  if (/relation .* does not exist|could not find the table/i.test(message)) {
    return `${message} — a table is missing. Run database/schema.sql / database/repair.sql in the Supabase SQL Editor (see README).`;
  }
  return message;
}

export async function getHousehold(nodeId: string): Promise<HouseholdRow | null> {
  if (!nodeId) return null;
  const { data, error } = await getServerSupabase()
    .from("households")
    .select("*")
    .eq("node_id", nodeId)
    .maybeSingle();

  if (error) throw error;
  return (data as HouseholdRow | null) ?? null;
}

export async function readProfile(userId: string) {
  const { data, error } = await getServerSupabase()
    .from("resident_profiles")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw error;
  return (data as ResidentProfileRow | null) ?? null;
}

type ProfileInput = {
  nodeId: string;
  fullName?: string;
  phoneNumber?: string;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
};

/** Creates or updates the resident's profile row. Throws on database errors. */
export async function saveProfile(user: User, input: ProfileInput, existing: ResidentProfileRow | null) {
  const household = await getHousehold(input.nodeId);
  if (!household) {
    const err = new Error("That household node was not found. Pick another node.");
    (err as Error & { status?: number }).status = 404;
    throw err;
  }

  const row = {
    user_id: user.id,
    node_id: household.node_id,
    area: nearestAreaProfile(household.latitude, household.longitude).area,
    full_name: input.fullName ?? existing?.full_name ?? "",
    phone_number: input.phoneNumber ?? existing?.phone_number ?? "",
    emergency_contact_name: input.emergencyContactName ?? existing?.emergency_contact_name ?? "",
    emergency_contact_phone: input.emergencyContactPhone ?? existing?.emergency_contact_phone ?? "",
    updated_at: new Date().toISOString(),
  };

  const { error } = await getServerSupabase()
    .from("resident_profiles")
    .upsert(row, { onConflict: "user_id" });

  if (error) throw error;

  // Keep the login metadata in sync so the profile can always be recovered.
  await getServerSupabase()
    .auth.admin.updateUserById(user.id, {
      user_metadata: {
        ...(user.user_metadata ?? {}),
        node_id: row.node_id,
        full_name: row.full_name,
        phone_number: row.phone_number,
        emergency_contact_name: row.emergency_contact_name,
        emergency_contact_phone: row.emergency_contact_phone,
      },
    })
    .catch(() => undefined);

  return { profile: row, household };
}

/**
 * Returns the stored profile, or rebuilds it from the sign-up metadata
 * (node chosen at sign-up) when the row is missing. Returns null when the
 * resident never chose a node.
 */
export async function getOrRecoverProfile(user: User) {
  const stored = await readProfile(user.id);
  if (stored) return stored;

  const metadata = (user.user_metadata ?? {}) as Record<string, unknown>;
  const nodeId = clean(metadata.node_id);
  if (!nodeId) return null;

  const household = await getHousehold(nodeId);
  if (!household) return null;

  await saveProfile(
    user,
    {
      nodeId,
      fullName: clean(metadata.full_name),
      phoneNumber: clean(metadata.phone_number),
      emergencyContactName: clean(metadata.emergency_contact_name),
      emergencyContactPhone: clean(metadata.emergency_contact_phone),
    },
    null
  );

  return readProfile(user.id);
}
