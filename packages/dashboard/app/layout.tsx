import type { Metadata } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { Toaster } from "sonner";
import "./global.css";

export const metadata: Metadata = {
  title: {
    template: "%s | Yavio",
    default: "Yavio Dashboard",
  },
  description: "Product analytics for MCP Apps and ChatGPT Apps",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Renders every page per request: a prerendered one has no nonce on its
  // scripts, and the Content-Security-Policy would block them.
  await connection();
  return (
    <html lang="en">
      <body className="min-h-screen bg-background font-sans antialiased">
        {children}
        <Toaster position="bottom-right" />
      </body>
    </html>
  );
}
