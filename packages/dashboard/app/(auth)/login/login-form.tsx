"use client";

import { AuthCard } from "@/components/layout/auth-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { safeCallbackPath } from "@/lib/auth/safe-callback";
import { type LoginInput, loginSchema } from "@/lib/auth/validation";
import { zodResolver } from "@hookform/resolvers/zod";
import { signIn } from "next-auth/react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";

/** Logins the server refused for another reason than the password, by code. */
const REFUSED: Record<string, string> = {
  rate_limited: "Too many sign-in attempts. Please wait a minute and try again.",
  busy: "The server is busy. Please try again in a few seconds.",
  unconfirmed:
    'Please confirm your email address first, with the link we sent you. No email, not even in the spam folder? "Forgot password?" activates your account too.',
  unconfirmed_unsent:
    "Please confirm your email address first. We couldn't send you a link right now, so please try again later.",
  unconfirmed_expired:
    'This sign-up wasn\'t confirmed within 24 hours. Please sign up again, or activate it with "Forgot password?".',
};

export function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const callbackUrl = searchParams.get("callbackUrl");
  const [error, setError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginInput>({ resolver: zodResolver(loginSchema) });

  async function onSubmit(data: LoginInput) {
    setError(null);
    const result = await signIn("credentials", {
      email: data.email,
      password: data.password,
      redirect: false,
    });

    if (result?.error) {
      setError((result.code && REFUSED[result.code]) || "Invalid email or password");
    } else {
      router.push(safeCallbackPath(callbackUrl, window.location.origin));
    }
  }

  return (
    <AuthCard title="Sign in" description="Enter your credentials to access your dashboard">
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        {error && (
          <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</div>
        )}
        <div className="space-y-2">
          <Label htmlFor="email">Email</Label>
          <Input id="email" type="email" placeholder="you@example.com" {...register("email")} />
          {errors.email && <p className="text-sm text-destructive">{errors.email.message}</p>}
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">Password</Label>
            <Link href="/forgot-password" className="text-xs text-muted-foreground hover:underline">
              Forgot password?
            </Link>
          </div>
          <Input id="password" type="password" {...register("password")} />
          {errors.password && <p className="text-sm text-destructive">{errors.password.message}</p>}
        </div>
        <Button type="submit" className="w-full" disabled={isSubmitting}>
          {isSubmitting ? "Signing in..." : "Sign in"}
        </Button>
      </form>
      <Separator className="my-4" />
      <p className="text-center text-sm text-muted-foreground">
        {"Don't have an account? "}
        <Link
          href={
            callbackUrl ? `/register?callbackUrl=${encodeURIComponent(callbackUrl)}` : "/register"
          }
          className="font-medium text-foreground hover:underline"
        >
          Sign up
        </Link>
      </p>
    </AuthCard>
  );
}
