import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  webpack: (config) => {
    // face-api.js has a Node-only `require("fs")` fallback that never runs in the browser;
    // webpack flags it as "Critical dependency". Hide only that warning, from only that package.
    config.ignoreWarnings = [
      ...(config.ignoreWarnings ?? []),
      { module: /@vladmandic[\\/]face-api/, message: /Critical dependency/ },
    ];
    return config;
  },
};

export default nextConfig;
