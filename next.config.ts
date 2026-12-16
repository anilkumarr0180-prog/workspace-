import type { NextConfig } from "next";

const extraAllowedOrigins = (process.env.NEXT_ALLOWED_ORIGINS || '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);

const allowedTunnelAndConfiguredOrigins = [
  '*.trycloudflare.com',
  ...extraAllowedOrigins,
];

const nextConfig: NextConfig = {
  /* config options here */
  ...(process.env.NEXT_OUTPUT_STANDALONE === 'true'
    ? { output: 'standalone' as const }
    : {}),
  allowedDevOrigins: allowedTunnelAndConfiguredOrigins,
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    serverActions: {
      allowedOrigins: allowedTunnelAndConfiguredOrigins,
    },
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async rewrites() {
    return [
      {
        source: '/api/webhooks/razorpa',
        destination: '/api/webhooks/razorpay',
      },
    ];
  },
};

export default nextConfig;
