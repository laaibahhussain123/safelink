"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { createClient, type User } from "@supabase/supabase-js";

export default function Home() {
  const [user, setUser] = useState<User | null>(null);
  const [status, setStatus] = useState("");
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const isConfigured = Boolean(supabaseUrl && supabaseAnonKey);

  const supabase = useMemo(() => {
    if (!supabaseUrl || !supabaseAnonKey) return null;
    return createClient(supabaseUrl, supabaseAnonKey);
  }, [supabaseUrl, supabaseAnonKey]);

  useEffect(() => {
    if (!supabase) return;

    supabase.auth.getSession().then(({ data }) => {
      setUser(data.session?.user ?? null);
    });

    const { data: listener } = supabase.auth.onAuthStateChange(
      (_event, session) => {
        setUser(session?.user ?? null);
      }
    );

    return () => {
      listener.subscription.unsubscribe();
    };
  }, [supabase]);

  useEffect(() => {
    if (!status) return;

    const timeout = window.setTimeout(() => {
      setStatus("");
    }, 10000);

    return () => window.clearTimeout(timeout);
  }, [status]);

  const signOut = async () => {
    if (!supabase) return;

    setStatus("");
    const { error } = await supabase.auth.signOut();

    if (error) {
      setStatus(error.message);
      return;
    }

    setStatus("Signed out successfully.");
  };

  return (
    <main className="min-h-screen bg-[#f7f3ea] text-[#101018]">
      <div className="h-14 bg-[repeating-linear-gradient(135deg,#101018_0,#101018_10px,#f7f3ea_10px,#f7f3ea_22px)]" />

      <section className="mx-auto grid min-h-[calc(100vh-56px)] w-full max-w-[1180px] gap-8 px-5 py-10 sm:px-8 lg:grid-cols-[1fr_360px] lg:items-center lg:px-10">
        <div>
          <p className="mb-5 text-xs font-black uppercase tracking-[0.32em] text-[#817765]">
            SafeLink
          </p>
          <h1 className="max-w-5xl text-[clamp(3.4rem,8vw,7.6rem)] font-black leading-[0.86] tracking-normal">
            Neighborhood
            <br />
            <span className="text-[#dc474f]">risk simulator</span>
          </h1>
          <p className="mt-8 max-w-2xl text-lg leading-8 text-[#766f64]">
            SafeLink maps household nodes, simulates fire, gas, and intrusion
            incidents, and shows exactly which nearby nodes fall inside the
            active affected cells. Use it as a control-room view for testing how
            local alerts spread across a neighborhood graph.
          </p>

          <div className="mt-10 flex flex-wrap gap-3">
            {!user && (
              <>
                <Link
                  href="/login"
                  className="rounded-[8px] border-2 border-[#101018] bg-white px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
                >
                  Log In
                </Link>
                <Link
                  href="/signup"
                  className="rounded-[8px] border-2 border-[#101018] bg-[#f0d35f] px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
                >
                  Sign Up
                </Link>
                <Link
                  href="/resident/login"
                  className="rounded-[8px] border-2 border-[#101018] bg-[#e9f4f1] px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
                >
                  Resident Login
                </Link>
                <Link
                  href="/resident/signup"
                  className="rounded-[8px] border-2 border-[#101018] bg-[#ecf2f8] px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
                >
                  Resident Sign Up
                </Link>
              </>
            )}
            {user && user.user_metadata?.resident_role === "resident" && (
              <Link
                href="/resident/dashboard"
                className="rounded-[8px] border-2 border-[#101018] bg-[#f0d35f] px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
              >
                Go to my dashboard
              </Link>
            )}
            {user && user.user_metadata?.resident_role !== "resident" && (
              <>
                <Link
                  href="/operations"
                  className="rounded-[8px] border-2 border-[#101018] bg-[#f0d35f] px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
                >
                  Go to dashboard
                </Link>
                <Link
                  href="/iot"
                  className="rounded-[8px] border-2 border-[#101018] bg-[#e9f4f1] px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
                >
                  IoT kit
                </Link>
              </>
            )}
            {user && (
              <button
                type="button"
                onClick={signOut}
                className="rounded-[8px] border-2 border-[#101018] bg-white px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
              >
                Sign Out
              </button>
            )}
          </div>

          {!isConfigured && (
            <p className="mt-5 max-w-xl rounded-[8px] border-2 border-[#f0d35f] bg-[#fff8db] p-3 text-sm font-bold text-[#6f5b15]">
              Supabase public keys are missing, so login and signup are not
              active yet.
            </p>
          )}
          {status && (
            <p className="mt-5 max-w-xl rounded-[8px] border-2 border-[#cfc5b2] bg-white p-3 text-sm font-bold text-[#766f64]">
              {status}
            </p>
          )}
        </div>

        <aside className="rounded-[8px] border-2 border-[#101018] bg-white p-6 shadow-[8px_8px_0_#101018]">
          <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
            What It Shows
          </p>
          <div className="mt-6 space-y-4">
            {[
              ["Node graph", "Browse the Supabase household-node dataset."],
              ["Risk cells", "See the active affected cells on the map."],
              ["Affected nodes", "Show only nodes inside those affected cells."],
              ["Incident flow", "Trigger, expand, resolve, and reset events."],
            ].map(([title, body]) => (
              <div
                key={title}
                className="rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-4"
              >
                <p className="text-lg font-black">{title}</p>
                <p className="mt-1 text-sm font-bold leading-6 text-[#766f64]">
                  {body}
                </p>
              </div>
            ))}
          </div>
        </aside>
      </section>
    </main>
  );
}
