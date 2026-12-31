import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: 'export',
  // basePath no longer needed for root domain deployment
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
