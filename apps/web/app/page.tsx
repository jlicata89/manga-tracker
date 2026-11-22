"use client";
import { Workspace } from "./workspace";
import { useEffect, useState, type FormEvent } from "react";
type Totals = {
  series: number;
  releases: number;
  followed: number;
  owned: number;
  upcoming: number;
};
export default function Home() {
  const [totals, setTotals] = useState<Totals | null>(null),
    [state, setState] = useState("loading"),
    [error, setError] = useState("");
  async function refresh() {
    try {
      const r = await fetch("/api/v1/dashboard", { cache: "no-store" });
      if (r.status === 401) {
        setState("login");
        return;
      }
      if (!r.ok) throw Error();
      setTotals(await r.json());
      setState("ready");
    } catch {
      setState("failed");
      setError("The catalog is unavailable. Try again.");
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  async function login(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const password = new FormData(e.currentTarget).get("password");
    try {
      const r = await fetch("/api/v1/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!r.ok) {
        setError(
          r.status === 429
            ? "Too many attempts. Try again in one minute."
            : "Sign-in failed. Check your password.",
        );
        return;
      }
      setError("");
      await refresh();
    } catch {
      setError("Could not connect to the server.");
    }
  }
  return (
    <>
      {state === "login" ? (
        <section className="login">
          <h1>Admin sign in</h1>
          <form onSubmit={login}>
            <label>
              Admin password
              <input
                autoComplete="current-password"
                name="password"
                type="password"
                required
              />
            </label>
            <button>Sign in</button>
          </form>
        </section>
      ) : state === "ready" && totals ? (
        <Workspace
          logout={async () => {
            try {
              const r = await fetch("/api/v1/logout", { method: "POST" });
              if (!r.ok && r.status !== 401) throw Error();
              setError("");
              setTotals(null);
              setState("login");
            } catch {
              setError("Could not sign out. Try again.");
            }
          }}
        />
      ) : state === "loading" ? (
        <p role="status">Opening catalog…</p>
      ) : (
        <button onClick={refresh}>Retry</button>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
