import { NextResponse } from "next/server";
import { alertRadiusMeters } from "@/app/lib/alertRadius";
import { coordinateToCell, distanceMeters } from "@/app/lib/geo";
import {
  errorMessage,
  getServerSupabase,
  jsonError,
  requireOperator,
} from "@/app/lib/supabaseServer";
import {
  fireBehavior,
  gasBehavior,
  intrusionBehavior,
  nearestAreaProfile,
} from "@/app/lib/simulationProfiles";

const INCIDENT_TYPES = ["fire", "gas", "intrusion"] as const;

type Household = {
  node_id: string;
  latitude: number;
  longitude: number;
};

type ResidentProfile = {
  user_id: string;
  node_id: string;
  full_name?: string | null;
  emergency_contact_name?: string | null;
  emergency_contact_phone?: string | null;
  notified_at?: string | null;
};

const notificationRadius = alertRadiusMeters;

function normalizePhone(phone: string) {
  const trimmed = phone.trim();
  if (trimmed.startsWith("+")) return trimmed;

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length > 10) return `+${digits}`;

  return trimmed;
}

async function sendSms(to: string, body: string) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;

  if (!accountSid || !authToken || !from) {
    console.warn("Twilio SMS skipped: missing TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, or TWILIO_FROM_NUMBER.");
    return false;
  }

  const params = new URLSearchParams({
    To: normalizePhone(to),
    From: from,
    Body: body,
  });

  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    }
  );

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    console.error("Twilio SMS failed:", response.status, errorText);
  }

  return response.ok;
}

async function notifyEmergencyContacts(
  origin: Household,
  incident: {
    incident_id: string;
    incident_type: string;
    severity: number;
    title: string;
  }
) {
  const supabase = getServerSupabase();
  const radiusMeters = notificationRadius(
    incident.incident_type,
    incident.severity
  );
  const latitudeDelta = radiusMeters / 110540;
  const longitudeDelta =
    radiusMeters /
    Math.max(1, 111320 * Math.cos((origin.latitude * Math.PI) / 180));

  const { data: nearbyHouseholds } = await supabase
    .from("households")
    .select("node_id,latitude,longitude")
    .gte("latitude", origin.latitude - latitudeDelta)
    .lte("latitude", origin.latitude + latitudeDelta)
    .gte("longitude", origin.longitude - longitudeDelta)
    .lte("longitude", origin.longitude + longitudeDelta)
    .limit(1200);

  const relevantNodeIds = new Set(
    ((nearbyHouseholds ?? []) as Household[])
      .filter((household) => distanceMeters(origin, household) <= radiusMeters)
      .map((household) => household.node_id)
  );

  if (relevantNodeIds.size === 0) return 0;

  const { data: profiles } = await supabase
    .from("resident_profiles")
    .select(
      "user_id,node_id,full_name,emergency_contact_name,emergency_contact_phone,notified_at"
    )
    .in("node_id", Array.from(relevantNodeIds));

  let sentCount = 0;

  for (const profile of ((profiles ?? []) as ResidentProfile[])) {
    if (!profile.emergency_contact_phone) continue;

    const sent = await sendSms(
      profile.emergency_contact_phone,
      `SafeLink ALERT: ${incident.incident_type.toUpperCase()} (severity ${incident.severity}) reported near ${profile.full_name || "a resident"}'s home. ${incident.title}. Stay alert and follow safety instructions.`
    );

    if (sent) {
      sentCount += 1;
      await supabase
        .from("resident_profiles")
        .update({ notified_at: new Date().toISOString() })
        .eq("user_id", profile.user_id);
    }
  }

  return sentCount;
}

async function safeNotify(
  origin: Household,
  incident: Parameters<typeof notifyEmergencyContacts>[1]
) {
  try {
    return await notifyEmergencyContacts(origin, incident);
  } catch (error) {
    console.error("SMS notification failed (incident still created):", error);
    return 0;
  }
}

async function fetchHouseholdsInRadiusBox(
  origin: Household,
  radiusMeters: number
) {
  const supabase = getServerSupabase();
  const pageSize = 1000;
  const rows: Household[] = [];
  const latitudeDelta = radiusMeters / 110540;
  const longitudeDelta =
    radiusMeters /
    Math.max(1, 111320 * Math.cos((origin.latitude * Math.PI) / 180));

  for (let from = 0; ; from += pageSize) {
    const to = from + pageSize - 1;
    const { data, error } = await supabase
      .from("households")
      .select("node_id,latitude,longitude")
      .gte("latitude", origin.latitude - latitudeDelta)
      .lte("latitude", origin.latitude + latitudeDelta)
      .gte("longitude", origin.longitude - longitudeDelta)
      .lte("longitude", origin.longitude + longitudeDelta)
      .range(from, to);

    if (error) {
      throw error;
    }

    rows.push(...((data ?? []) as Household[]));

    if (!data || data.length < pageSize) {
      break;
    }
  }

  return rows;
}

export async function POST(req: Request) {
  const denied = await requireOperator(req);
  if (denied) return denied;

  try {
    const supabase = getServerSupabase();
    const body = await req.json().catch(() => null);

    if (!body || typeof body !== "object") {
      return jsonError("Request body must be JSON.", 400);
    }

    const originNodeId = String(body.originNodeId ?? "").trim();
    const incidentType = String(body.incidentType ?? "").trim().toLowerCase();
    const severity = Number(body.severity ?? 1);
    const title =
      String(body.title ?? "").trim() || `${incidentType.toUpperCase()} detected`;
    const description = typeof body.description === "string" ? body.description : "";

    if (!originNodeId) return jsonError("Select a node first.", 400);
    if (!INCIDENT_TYPES.includes(incidentType as (typeof INCIDENT_TYPES)[number])) {
      return jsonError("Incident type must be fire, gas or intrusion.", 400);
    }
    if (![1, 2, 3].includes(severity)) {
      return jsonError("Severity must be 1 (Low), 2 (Medium) or 3 (High).", 400);
    }

    const { data: origin, error: originError } = await supabase
      .from("households")
      .select("*")
      .eq("node_id", originNodeId)
      .maybeSingle();

    if (originError) throw originError;

    if (!origin) {
      return jsonError("Selected node was not found in households.", 404);
    }

    const areaProfile = nearestAreaProfile(origin.latitude, origin.longitude);
    const intrusionProfile =
      incidentType === "intrusion" ? intrusionBehavior() : null;
    const finalSeverity =
      incidentType === "intrusion" && intrusionProfile?.isFalseAlarm ? 1 : severity;
    const datasetNote =
      incidentType === "fire"
        ? `Nearest historical area: ${areaProfile.area} (${areaProfile.zone}). Likely cause: ${areaProfile.commonCause}. Avg response: ${areaProfile.responseMinutes} min.`
        : incidentType === "gas"
          ? `Gas calibrated from SF baseline, modified by ${areaProfile.area} weather. Avg response: ${gasBehavior(areaProfile, finalSeverity).responseMinutes} min.`
          : intrusionProfile?.isFalseAlarm
            ? "Dataset-calibrated false alarm based on Hyderabad intrusion baseline."
            : `Dataset-calibrated ${intrusionProfile?.attackType.toUpperCase()} intrusion alert.`;

    const { data: incident, error: incidentError } = await supabase
      .from("incidents")
      .insert({
        origin_node_id: originNodeId,
        title,
        description: [description, datasetNote].filter(Boolean).join(" "),
        incident_type: incidentType,
        severity: finalSeverity,
        status: "active",
        started_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (incidentError || !incident) {
      throw incidentError ?? new Error("Incident insert returned no row");
    }

    if (incidentType === "intrusion") {
      const radiusMeters = intrusionProfile?.radiusMeters ?? 120;
      const nearbyHouseholds = await fetchHouseholdsInRadiusBox(
        origin,
        radiusMeters
      );

      const alertRows = nearbyHouseholds
        .map((house) => {
          const distance = distanceMeters(origin, house);

          if (distance <= radiusMeters) {
            return {
              incident_id: incident.incident_id,
              node_id: house.node_id,
              confirmed:
                house.node_id === originNodeId &&
                !intrusionProfile?.isFalseAlarm,
            };
          }

          return null;
        })
        .filter((row): row is NonNullable<typeof row> => row !== null);

      if (alertRows.length > 0) {
        const { error: alertError } = await supabase.from("alerts").insert(alertRows);
        if (alertError) throw alertError;
      }

      const emergencyContactTexts = await safeNotify(origin, {
        incident_id: incident.incident_id,
        incident_type: incident.incident_type,
        severity: finalSeverity,
        title,
      });

      return NextResponse.json({
        message: intrusionProfile?.isFalseAlarm
          ? "False intrusion alarm propagated"
          : "Intrusion alert propagated",
        affectedCount: alertRows.length,
        emergencyContactTexts,
        datasetProfile: {
          area: areaProfile.area,
          attackType: intrusionProfile?.attackType,
          riskScore: intrusionProfile?.riskScore,
        },
      });
    }

    const config =
      incidentType === "gas"
        ? gasBehavior(areaProfile, finalSeverity)
        : fireBehavior(areaProfile, finalSeverity);

    const { cellX, cellY } = coordinateToCell(
      origin.latitude,
      origin.longitude
    );

    const { error: cellError } = await supabase.from("burning_cells").insert({
      incident_id: incident.incident_id,
      cell_x: cellX,
      cell_y: cellY,
      risk_level: config.risk,
      decay_factor: config.decay,
    });
    if (cellError) throw cellError;

    const emergencyContactTexts = await safeNotify(origin, {
      incident_id: incident.incident_id,
      incident_type: incident.incident_type,
      severity: finalSeverity,
      title,
    });

    return NextResponse.json({
      message: "Incident created",
      affectedCount: 1,
      emergencyContactTexts,
      datasetProfile: {
        area: areaProfile.area,
        zone: areaProfile.zone,
        cause: config.cause,
        responseMinutes: config.responseMinutes,
        risk: config.risk,
        decay: config.decay,
      },
    });
  } catch (error) {
    console.error("REPORT INCIDENT ERROR:", error);
    return jsonError(`Could not create incident: ${errorMessage(error)}`);
  }
}
