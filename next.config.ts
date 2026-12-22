import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // CLAUDE.md holds this project's agent instructions. Without these, `next dev` writes AGENTS.md.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default nextConfig;
