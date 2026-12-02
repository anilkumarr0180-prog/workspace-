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
  allowedDevOrigins: allowedTunnelAndConfiguredOrigins,
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    turbopackPluginRuntimeStrategy: 'forceWorkerThreads',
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
