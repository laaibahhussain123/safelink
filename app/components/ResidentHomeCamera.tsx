"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { analyze, enrolFace, forgetAllFaces, household, removeMember, type Analysis, type BoxKind } from "@/app/lib/visionModels";

const BOX_COLOR: Record<BoxKind, string> = { known: "#2f8a5b", unknown: "#dc474f", person: "#dc474f", weapon: "#7c3aed" };

/** Direct live video from the camera (e.g. phone IP Webcam: http://<phone-ip>:8080/video). Smooth, no server hop. */
const STREAM_URL = process.env.NEXT_PUBLIC_CAMERA_STREAM_URL?.trim() || "";
/** The home hub's own video with its boxes drawn in (e.g. http://localhost:8090/stream). Used while the hub is online. */
const HUB_STREAM_URL = process.env.NEXT_PUBLIC_HUB_STREAM_URL?.trim() || "";
/** NEXT_PUBLIC_CAMERA_AI=off turns off the in-browser AI (the home hub, if running, still works). */
const BROWSER_AI = (process.env.NEXT_PUBLIC_CAMERA_AI ?? "on").toLowerCase() !== "off";

type Consent = { shareUntil: string | null; away: boolean; lastSuspicious: { at: string; summary: string } | null };

/**
 * The resident's own view of their home camera. Only the resident sees it by default.
 * - AI (on this device) marks people and faces in every frame.
 * - Away mode: a person or face in view sends that one frame to the control room as an alert.
 * - "Share live view" lets the control room watch for a limited time; "Stop" ends it.
 */
export default function ResidentHomeCamera({
  nodeId,
  getToken,
}: {
  nodeId: string;
  getToken: () => Promise<string | null>;
}) {
  const aiImg = useRef<HTMLImageElement | null>(null);
  const [aiSize, setAiSize] = useState({ w: 1, h: 1 });
  const urlRef = useRef<string | null>(null);
  const busy = useRef(false);
  const lastSent = useRef(0);
  const [frame, setFrame] = useState<string | null>(null);
  const [camStatus, setCamStatus] = useState("Connecting to your camera…");
  const [ai, setAi] = useState<Analysis | null>(null);
  const [aiState, setAiState] = useState<"loading" | "on" | "error">("loading");
  const [consent, setConsent] = useState<Consent>({ shareUntil: null, away: false, lastSuspicious: null });
  const [note, setNote] = useState("");
  const [now, setNow] = useState(0);
  const [members, setMembers] = useState<string[]>([]);
  const [newName, setNewName] = useState("");
  const [faceNote, setFaceNote] = useState("");
  // Python home hub (24/7 face recognition) status, relayed through SafeLink.
  const [hub, setHub] = useState<{
    online: boolean;
    members: { name: string; shots: number }[];
    message: string;
    view: { boxes: { label: string; score: number; x: number; y: number; w: number; h: number; kind: BoxKind }[]; w: number; h: number; summary: string; suspicious: boolean } | null;
  } | null>(null);
  const [hubStreamFailed, setHubStreamFailed] = useState(false);
  const hubView = hub?.online ? hub.view : null;
  const hubViewRef = useRef(hubView);
  hubViewRef.current = hubView;

  const hubCall = useCallback(
    async (body?: Record<string, unknown>) => {
      const token = await getToken();
      const res = await fetch("/api/iot/hub", {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      }).catch(() => null);
      return res?.ok ? res.json() : null;
    },
    [getToken]
  );

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const data = await hubCall();
      if (alive) setHub(data);
    };
    load();
    const t = window.setInterval(load, 250); // hub boxes 4x a second so they keep up with movement
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [hubCall]);

  useEffect(() => {
    setMembers([...new Set(household(nodeId).map((m) => m.name))]);
  }, [nodeId]);

  const call = useCallback(
    async (body: Record<string, unknown>) => {
      const token = await getToken();
      const res = await fetch("/api/iot/camera", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Error ${res.status}`);
      return data;
    },
    [getToken]
  );

  // Consent state for this home.
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const res = await fetch(`/api/iot/camera?consent=${encodeURIComponent(nodeId)}`, { cache: "no-store" }).catch(() => null);
      if (res?.ok && alive) setConsent(await res.json());
      if (alive) setNow(Date.now());
    };
    load();
    const t = window.setInterval(load, 10000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [nodeId]);

  /** One fresh photo from the camera (through the server, with the resident's login), as a loaded image. */
  const fetchSnapshot = useCallback(async (): Promise<HTMLImageElement | null> => {
    const token = await getToken();
    const res = await fetch(`/api/iot/camera?live=1&t=${Date.now()}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      cache: "no-store",
    }).catch(() => null);
    if (!res) {
      setCamStatus("Camera unreachable. Same Wi-Fi? Camera powered?");
      return null;
    }
    if (res.status === 403) {
      setCamStatus("No SafeLink camera is linked to your home.");
      return null;
    }
    if (res.status === 404) {
      setCamStatus("Camera not set up yet.");
      return null;
    }
    if (!res.ok) {
      setCamStatus("Camera unreachable. Same Wi-Fi? Camera powered?");
      return null;
    }
    const url = URL.createObjectURL(await res.blob());
    const img = new Image();
    await new Promise((ok, fail) => {
      img.onload = ok;
      img.onerror = fail;
      img.src = url;
    }).catch(() => null);
    setCamStatus("");
    return img.naturalWidth ? img : null;
  }, [getToken]);

  // DISPLAY: smooth live video. A phone (IP Webcam) streams directly; otherwise photos refresh ~2x a second.
  useEffect(() => {
    if (STREAM_URL) return;
    let alive = true;
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      const img = await fetchSnapshot();
      inFlight = false;
      if (!alive || !img) return;
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      urlRef.current = img.src;
      setFrame(img.src);
    };
    tick();
    const t = window.setInterval(tick, 500);
    return () => {
      alive = false;
      window.clearInterval(t);
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    };
  }, [fetchSnapshot]);

  const sendFrame = useCallback(
    async (summary: string, auto: boolean) => {
      const img = aiImg.current ?? (await fetchSnapshot());
      if (!img?.naturalWidth) return;
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d")?.drawImage(img, 0, 0);
      try {
        const res = await call({ action: "suspicious", image: canvas.toDataURL("image/jpeg", 0.85), summary });
        lastSent.current = Date.now();
        setNote(
          res.skipped
            ? "Already sent a photo in the last 30 s."
            : `${auto ? "Away mode: " : ""}photo sent to the control room at ${new Date().toLocaleTimeString()}.`
        );
      } catch (error) {
        setNote(`Could not send: ${error instanceof Error ? error.message : error}`);
      }
    },
    [call, fetchSnapshot]
  );

  // AI: runs in the background on its own snapshot every ~2 s, so it never slows the video down.
  const away = consent.away;
  useEffect(() => {
    let alive = true;
    const run = async () => {
      if (!BROWSER_AI || busy.current || hubViewRef.current) return; // hub's stronger AI in charge, or switched off
      busy.current = true;
      try {
        const img = await fetchSnapshot();
        if (!alive || !img) return;
        const result = await analyze(img, nodeId);
        if (!alive) return;
        if (aiImg.current && aiImg.current.src !== urlRef.current) URL.revokeObjectURL(aiImg.current.src);
        aiImg.current = img;
        setAiSize({ w: img.naturalWidth, h: img.naturalHeight });
        setAi(result);
        setAiState("on");
        if (away && result.suspicious && Date.now() - lastSent.current > 60000) {
          await sendFrame(result.reasons.join(", "), true);
        }
      } catch (error) {
        console.warn("AI failed:", error);
        if (alive) setAiState("error");
      } finally {
        busy.current = false;
      }
    };
    run();
    const t = window.setInterval(run, 2000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [away, fetchSnapshot, nodeId, sendFrame]);

  const shared = Boolean(consent.shareUntil && new Date(consent.shareUntil).getTime() > now);
  const boxes = hubView ? hubView.boxes : ai?.boxes ?? [];
  const { w, h } = hubView ? { w: hubView.w, h: hubView.h } : aiSize;
  const summaryText = hubView ? hubView.summary : ai?.summary;
  const suspiciousNow = hubView ? hubView.suspicious : ai?.suspicious;
  const showing = Boolean(STREAM_URL || frame);
  // Hub online + its stream set: show the hub's video, boxes already drawn in (no overlay needed).
  const hubStream = Boolean(HUB_STREAM_URL && hub?.online && !hubStreamFailed);

  return (
    <section className="rounded-[8px] border-2 border-[#101018] bg-white p-5 shadow-[8px_8px_0_#101018]">
      <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">My home camera</p>
      <h2 className="mt-2 text-3xl font-black">What&apos;s happening at home</h2>

      <div className="relative mt-4">
        {showing && !camStatus ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={hubStream ? "hub" : "camera"}
            src={hubStream ? HUB_STREAM_URL : STREAM_URL || (frame as string)}
            onError={() => hubStream && setHubStreamFailed(true)}
            alt="Your home camera"
            className="aspect-[4/3] w-full rounded-[8px] border-2 border-[#101018] bg-[#101018] object-cover"
          />
        ) : (
          <div className="grid aspect-[4/3] place-items-center rounded-[8px] border-2 border-dashed border-[#cfc5b2] p-4 text-center text-sm font-bold text-[#766f64]">
            {camStatus}
          </div>
        )}
        {showing &&
          !camStatus &&
          !hubStream &&
          boxes.map((b, i) => (
            <div
              key={`${b.kind}-${i}`}
              className="pointer-events-none absolute border-2"
              style={(() => {
                // keep every box inside the picture
                const x1 = Math.max(0, b.x / w), y1 = Math.max(0, b.y / h);
                const x2 = Math.min(1, (b.x + b.w) / w), y2 = Math.min(1, (b.y + b.h) / h);
                return {
                  left: `${x1 * 100}%`,
                  top: `${y1 * 100}%`,
                  width: `${Math.max(0, x2 - x1) * 100}%`,
                  height: `${Math.max(0, y2 - y1) * 100}%`,
                  borderColor: BOX_COLOR[b.kind],
                  transition: "left 0.25s linear, top 0.25s linear, width 0.25s linear, height 0.25s linear",
                };
              })()}
            >
              <span
                className="absolute left-0 top-0 -translate-y-full whitespace-nowrap px-1 text-[10px] font-black text-white"
                style={{ background: BOX_COLOR[b.kind] }}
              >
                {b.label} {Math.round(b.score * 100)}%
              </span>
            </div>
          ))}
      </div>

      <p className={`mt-2 text-sm font-black ${suspiciousNow ? "text-[#dc474f]" : "text-[#4d473f]"}`}>
        {hubView
          ? `AI: ${summaryText}`
          : aiState === "loading"
            ? "AI starting…"
            : aiState === "error"
              ? "AI unavailable"
              : `AI: ${summaryText ?? "…"}`}
      </p>

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <button
          type="button"
          onClick={async () => setConsent(await call({ action: "away", on: !consent.away }).catch(() => consent))}
          className={`rounded-[8px] border-2 border-[#101018] px-3 py-2 text-xs font-black uppercase tracking-[0.12em] ${consent.away ? "bg-[#dc474f] text-white" : "bg-white"}`}
        >
          {consent.away ? "Away mode ON" : "Turn on Away mode"}
        </button>
        <button
          type="button"
          onClick={async () => {
            setConsent(await call(shared ? { action: "stop" } : { action: "share", minutes: 30 }).catch(() => consent));
            setNow(Date.now());
          }}
          className={`rounded-[8px] border-2 border-[#101018] px-3 py-2 text-xs font-black uppercase tracking-[0.12em] ${shared ? "bg-[#f0d35f]" : "bg-white"}`}
        >
          {shared ? "Stop sharing live view" : "Share live view (30 min)"}
        </button>
        <button
          type="button"
          disabled={!showing}
          onClick={() => sendFrame(ai?.summary ?? "Sent by resident", false)}
          className="rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-xs font-black uppercase tracking-[0.12em] disabled:opacity-50"
        >
          Send this to control room
        </button>
      </div>

      <p className="mt-3 text-xs font-bold text-[#766f64]">
        {shared
          ? `Control room can see your live view until ${new Date(consent.shareUntil as string).toLocaleTimeString()}.`
          : "Your camera is private."}
        {consent.away && " Away mode is on."}
      </p>
      {note && <p className="mt-1 text-xs font-black text-[#33786f]">{note}</p>}
      <div className="mt-5 rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] p-4">
        <p className="text-xs font-black uppercase tracking-[0.2em] text-[#817765]">Household faces</p>
        <p className="mt-1 text-xs font-bold text-[#4d473f]">
          Add the people who live here. Stand alone in front of the camera in good light.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Name, e.g. Jaisika"
            className="min-w-0 flex-1 rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-sm font-bold"
          />
          <button
            type="button"
            disabled={!showing || !newName.trim()}
            onClick={async () => {
              setFaceNote("Adding face…");
              const img = await fetchSnapshot();
              if (!img) return setFaceNote("Could not get a photo from the camera.");
              const typed = newName.trim();
              const name = typed.charAt(0).toUpperCase() + typed.slice(1);
              if (hub?.online) await hubCall({ action: "enroll", name });
              try {
                const list = await enrolFace(img, nodeId, name);
                setMembers([...new Set(list.map((m) => m.name))]);
                // With the hub online, its own live progress ("Adding X: 3/5" … "X added.") is shown below instead.
                setFaceNote(hub?.online ? "" : `${name} added.`);
                setNewName("");
              } catch (error) {
                setFaceNote(
                  error instanceof Error ? error.message : String(error)
                );
              }
            }}
            className="rounded-[8px] border-2 border-[#101018] bg-[#2f8a5b] px-4 py-2 text-xs font-black uppercase tracking-[0.12em] text-white disabled:opacity-50"
          >
            Add face from camera
          </button>
        </div>
        {faceNote && <p className="mt-2 text-xs font-black text-[#33786f]">{faceNote}</p>}
        <p className="mt-2 text-xs font-black">
          <span className={hub?.online ? "text-[#2f8a5b]" : "text-[#817765]"}>
            {hub?.online ? "● Home hub online" : "○ Home hub offline"}
          </span>
          {hub?.online && hub.members.length > 0 && (
            <span className="text-[#4d473f]">
              {" "}
              · {hub.members.map((h) => h.name).join(", ")}
            </span>
          )}
        </p>
        {hub?.online && hub.message && <p className="mt-1 text-xs font-bold text-[#4d473f]">{hub.message}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          {members.length === 0 && !(hub?.members.length) && (
            <span className="text-xs font-bold text-[#766f64]">No household faces added yet.</span>
          )}
          {[...new Set([...members, ...(hub?.members ?? []).map((h) => h.name)])].map((m) => (
            <span key={m} className="inline-flex items-center gap-2 rounded-full border-2 border-[#101018] bg-white px-3 py-1 text-xs font-black">
              {m}
              <button
                type="button"
                aria-label={`Remove ${m}`}
                onClick={() => {
                  setMembers([...new Set(removeMember(nodeId, m).map((x) => x.name))]);
                  if (hub?.members.some((h) => h.name === m)) void hubCall({ action: "forget", name: m });
                }}
                className="text-[#dc474f]"
              >
                ×
              </button>
            </span>
          ))}
          {members.length > 0 && (
            <button
              type="button"
              onClick={() => {
                forgetAllFaces(nodeId);
                setMembers([]);
              }}
              className="text-xs font-black underline"
            >
              Forget all faces
            </button>
          )}
        </div>
      </div>

    </section>
  );
}
