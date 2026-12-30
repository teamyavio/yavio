"use client";

import { AuthCard } from "@/components/layout/auth-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ErrorCode } from "@yavio/shared/error-codes";
import { signIn } from "next-auth/react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, useState } from "react";

export function VerifyEmailContent() {
  const router = useRouter();
  const token = useSearchParams().get("token");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(!token);
  const [error, setError] = useState<string | null>(null);

  async function confirm(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const body = await res.json();
      if (res.ok) {
        const login = await signIn("credentials", {
          email: body.email,
          password,
          redirect: false,
        });
        router.push(login?.error ? "/login" : "/");
        return;
      }
      if (body.code === ErrorCode.DASHBOARD.INVALID_EMAIL_VERIFICATION_TOKEN) setInvalid(true);
      setError(body.error ?? "Something went wrong. Please try again.");
    } catch {
      setError("Something went wrong. Please try again.");
    }
    setBusy(false);
  }

  if (invalid) {
    return (
      <AuthCard
        title="This link doesn't work"
        description="It is expired or was already used. If your account isn't active yet, sign in and we'll send you a new one."
      >
        <Link href="/login">
          <Button variant="outline" className="w-full">
            Go to login
          </Button>
        </Link>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="Confirm your email"
      description="Enter the password you chose at sign-up to activate your account."
    >
      <form onSubmit={confirm} className="space-y-4">
        {error && (
          <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</div>
        )}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">Password</Label>
            <Link href="/forgot-password" className="text-xs text-muted-foreground hover:underline">
              Forgot password?
            </Link>
          </div>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </div>
        <Button type="submit" className="w-full" disabled={busy}>
          {busy ? "Confirming..." : "Confirm and sign in"}
        </Button>
      </form>
      <p className="mt-4 text-center text-sm text-muted-foreground">
        Didn't sign up for Yavio? Then close this page.
      </p>
    </AuthCard>
  );
}
