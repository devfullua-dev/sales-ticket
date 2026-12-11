import path from 'node:path';
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

/** In docker, nginx serves /api and /socket.io on the same origin. For `next dev` they are proxied to API_DEV_URL. */
const apiDev = process.env.API_DEV_URL;

const config: NextConfig = {
  // standalone bundle for the Docker image; pnpm's symlinks cannot be copied on Windows without admin rights
  output: process.platform === 'win32' ? undefined : 'standalone',
  outputFileTracingRoot: path.join(__dirname, '../..'),
  transpilePackages: ['@tickets/shared'],
  reactStrictMode: true,
  poweredByHeader: false,
  // the repo-wide flat ESLint config runs in CI (`pnpm lint`); no need to lint twice during build
  eslint: { ignoreDuringBuilds: true },
  async rewrites() {
    if (!apiDev) return [];
    return [
      { source: '/api/:path*', destination: `${apiDev}/api/:path*` },
      { source: '/socket.io/:path*', destination: `${apiDev}/socket.io/:path*` },
    ];
  },
};

export default withNextIntl(config);
