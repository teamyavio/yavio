"use client";

import { AuthCard } from "@/components/layout/auth-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { type RegisterInput, registerSchema } from "@/lib/auth/validation";
import { zodResolver } from "@hookform/resolvers/zod";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";

/** The token of the invitation page the visitor was sent here from, if any. */
function inviteTokenIn(callbackUrl: string | null): string | undefined {
  return /^\/invite\/([0-9a-f]+)$/.exec(callbackUrl ?? "")?.[1];
}

export function RegisterForm() {
  const router = useRouter();
  const callbackUrl = useSearchParams().get("callbackUrl");
  const loginUrl = callbackUrl ? `/login?callbackUrl=${encodeURIComponent(callbackUrl)}` : "/login";
  const [confirm, setConfirm] = useState<{ email: string; sent: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<RegisterInput>({ resolver: zodResolver(registerSchema) });

  async function onSubmit(data: RegisterInput) {
    setError(null);
    const res = await fetch("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...data, inviteToken: inviteTokenIn(callbackUrl) }),
    });

    const body = await res.json().catch(() => null);
    if (!res.ok) {
      setError(body?.error ?? "Registration failed");
    } else if (body?.confirmEmail) {
      setConfirm({ email: data.email, sent: body.emailSent });
    } else {
      router.push(loginUrl);
    }
  }

  if (confirm) {
    return (
      <AuthCard
        title={confirm.sent ? "Check your inbox" : "Almost done"}
        description={
          confirm.sent
            ? `We sent a link to ${confirm.email}. Open it within 24 hours to activate your account.`
            : "Your account was created, but the confirmation email couldn't be sent. Sign in to get a new one."
        }
      >
        <Link href={loginUrl}>
          <Button variant="outline" className="w-full">
            Go to login
          </Button>
        </Link>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Create account" description="Get started with Yavio">
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        {error && (
          <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</div>
        )}
        <div className="space-y-2">
          <Label htmlFor="name">Name</Label>
          <Input id="name" placeholder="Your name" {...register("name")} />
          {errors.name && <p className="text-sm text-destructive">{errors.name.message}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="email">Email</Label>
          <Input id="email" type="email" placeholder="you@example.com" {...register("email")} />
          {errors.email && <p className="text-sm text-destructive">{errors.email.message}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="password">Password</Label>
          <Input id="password" type="password" {...register("password")} />
          {errors.password && <p className="text-sm text-destructive">{errors.password.message}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="confirmPassword">Confirm Password</Label>
          <Input id="confirmPassword" type="password" {...register("confirmPassword")} />
          {errors.confirmPassword && (
            <p className="text-sm text-destructive">{errors.confirmPassword.message}</p>
          )}
        </div>
        <Button type="submit" className="w-full" disabled={isSubmitting}>
          {isSubmitting ? "Creating account..." : "Create account"}
        </Button>
      </form>
      <Separator className="my-4" />
      <p className="text-center text-sm text-muted-foreground">
        Already have an account?{" "}
        <Link href={loginUrl} className="font-medium text-foreground hover:underline">
          Sign in
        </Link>
      </p>
    </AuthCard>
  );
}
