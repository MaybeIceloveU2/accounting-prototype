import type { NextConfig } from "next";

// Next.js puts small scripts in the page, so scripts in the page have to be allowed. Nothing may come
// from another site, and no other site may show this one in a frame.
const policy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  poweredByHeader: false,
  headers: async () => [{
    source: "/:path*",
    headers: [
      { key: "Content-Security-Policy", value: policy },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "same-origin" },
    ],
  }],
  // CLAUDE.md holds this project's agent instructions. Without these, `next dev` writes AGENTS.md.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default nextConfig;
