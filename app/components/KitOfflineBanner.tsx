"use client";

import { useEffect, useState } from "react";

type Kit = { nodeId: string; nodeNumber: number | null; ageSeconds: number; online: boolean };

const ago = (s: number) => (s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);

/**
 * Heartbeat watch: every home kit reports every 2 s. If one goes quiet for 30 s the control room
 * sees it here, because silence can mean a power cut, Wi-Fi loss or someone pulling the kit out.
 */
export default function KitOfflineBanner() {
  const [kits, setKits] = useState<Kit[]>([]);

  useEffect(() => {
    const load = async () => {
      try {
        const res = await fetch("/api/iot/sensors?kits=1", { cache: "no-store" });
        if (res.ok) setKits((await res.json()).kits ?? []);
      } catch {
        // keep the last list
      }
    };
    load();
    const t = window.setInterval(load, 5000);
    return () => window.clearInterval(t);
  }, []);

  const offline = kits.filter((k) => !k.online);
  if (!offline.length) return null;

  return (
    <div role="alert" className="rounded-[8px] border-2 border-[#101018] bg-[#dc474f] p-4 text-white shadow-[6px_6px_0_#101018]">
      <p className="text-xs font-black uppercase tracking-[0.24em]">Kit offline · check this home</p>
      <ul className="mt-2 space-y-1">
        {offline.map((k) => (
          <li key={k.nodeId} className="text-lg font-black leading-snug">
            {k.nodeNumber ? `Node ${k.nodeNumber}` : `Node ${k.nodeId.slice(0, 8)}`}: no signal for {ago(k.ageSeconds)}
            <span className="block text-sm font-bold opacity-90">Possible power cut, Wi-Fi loss or the kit was unplugged.</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
