"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useMemo, useState } from "react";
import { createClient } from "@supabase/supabase-js";

type AuthPanelProps = {
  mode: "login" | "signup";
};

export default function AuthPanel({ mode }: AuthPanelProps) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);

  const isSignup = mode === "signup";
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const isConfigured = Boolean(supabaseUrl && supabaseAnonKey);

  const copy = useMemo(
    () =>
      isSignup
        ? {
            eyebrow: "Create Access",
            title: "Join SafeLink",
            body: "Create an operator account for the neighborhood simulation desk.",
            button: "Create Account",
            swapText: "Already have an account?",
            swapLink: "Log in",
            swapHref: "/login",
          }
        : {
            eyebrow: "Operator Login",
            title: "Welcome Back",
            body: "Log in before managing incidents, map state, and live risk spread.",
            button: "Log In",
            swapText: "New to SafeLink?",
            swapLink: "Create account",
            swapHref: "/signup",
          },
    [isSignup]
  );

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!isConfigured || !supabaseUrl || !supabaseAnonKey) {
      setStatus("Add NEXT_PUBLIC_SUPABASE_ANON_KEY in .env.local first.");
      return;
    }

    setLoading(true);
    setStatus("");

    const supabase = createClient(supabaseUrl, supabaseAnonKey);
    const result = isSignup
      ? await supabase.auth.signUp({
          email,
          password,
          options: {
            emailRedirectTo: `${window.location.origin}/operations`,
          },
        })
      : await supabase.auth.signInWithPassword({ email, password });

    setLoading(false);

    if (result.error) {
      setStatus(result.error.message);
      return;
    }

    if (!isSignup || result.data.session) {
      setStatus("Logged in successfully. Opening simulator...");
      router.push("/operations");
      router.refresh();
      return;
    }

    setStatus(
      "Account created. After email confirmation, you will be sent to the simulator."
    );
  };

  return (
    <main className="min-h-screen bg-[#f7f3ea] text-[#101018]">
      <div className="h-14 bg-[repeating-linear-gradient(135deg,#101018_0,#101018_10px,#f7f3ea_10px,#f7f3ea_22px)]" />

      <section className="mx-auto grid min-h-[calc(100vh-56px)] w-full max-w-[1120px] gap-8 px-5 py-10 sm:px-8 lg:grid-cols-[1fr_440px] lg:items-center lg:px-10">
        <div>
          <p className="mb-5 text-xs font-black uppercase tracking-[0.32em] text-[#817765]">
            {copy.eyebrow}
          </p>
          <h1 className="text-[clamp(3.4rem,8vw,7.4rem)] font-black leading-[0.86] tracking-normal">
            {copy.title.split(" ")[0]}
            <br />
            <span className="text-[#dc474f]">
              {copy.title.split(" ").slice(1).join(" ")}
            </span>
          </h1>
          <p className="mt-8 max-w-xl text-lg leading-8 text-[#766f64]">
            {copy.body}
          </p>

          <div className="mt-10 grid max-w-xl gap-4 sm:grid-cols-2">
            <div className="rounded-[8px] border-2 border-[#54a399] bg-[#e9f4f1] p-5">
              <p className="text-xs font-black uppercase tracking-[0.22em] text-[#817765]">
                Role
              </p>
              <p className="mt-2 text-2xl font-black">Control Desk</p>
            </div>
            <div className="rounded-[8px] border-2 border-[#5f86a8] bg-[#ecf2f8] p-5">
              <p className="text-xs font-black uppercase tracking-[0.22em] text-[#817765]">
                System
              </p>
              <p className="mt-2 text-2xl font-black">Supabase Auth</p>
            </div>
          </div>
        </div>

        <form
          onSubmit={handleSubmit}
          className="rounded-[8px] border-2 border-[#101018] bg-white p-6 shadow-[8px_8px_0_#101018]"
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
                SafeLink
              </p>
              <h2 className="mt-3 text-4xl font-black leading-none">
                {isSignup ? "Sign up" : "Log in"}
              </h2>
            </div>
            <Link
              href="/"
              className="rounded-full border-2 border-[#101018] px-4 py-2 text-xs font-black uppercase tracking-[0.12em] transition hover:bg-[#101018] hover:text-white"
            >
              Home
            </Link>
          </div>

          <div className="mt-8 space-y-5">
            <label className="block">
              <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                Email
              </span>
              <input
                className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
            </label>

            <label className="block">
              <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                Password
              </span>
              <input
                className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                type="password"
                value={password}
                minLength={6}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
            </label>

            {!isConfigured && (
              <p className="rounded-[8px] border-2 border-[#f0d35f] bg-[#fff8db] p-3 text-sm font-bold text-[#6f5b15]">
                Add `NEXT_PUBLIC_SUPABASE_ANON_KEY` in `.env.local` to enable
                login and signup.
              </p>
            )}

            {status && (
              <p className="rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-3 text-sm font-bold text-[#766f64]">
                {status}
              </p>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-[8px] border-2 border-[#101018] bg-[#dc474f] px-4 py-3 text-sm font-black uppercase tracking-[0.12em] text-white shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:bg-[#cfc5b2]"
            >
              {loading ? "Working..." : copy.button}
            </button>
          </div>

          <p className="mt-6 text-center text-sm font-bold text-[#766f64]">
            {copy.swapText}{" "}
            <Link href={copy.swapHref} className="text-[#dc474f] underline">
              {copy.swapLink}
            </Link>
          </p>
        </form>
      </section>
    </main>
  );
}
