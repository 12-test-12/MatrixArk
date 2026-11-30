import type { NextConfig } from 'next';
import { join } from 'node:path';

const apiOrigin = (process.env.MATRIXARK_API_ORIGIN ?? 'http://127.0.0.1:4000').replace(/\/$/, '');

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: join(__dirname, '../..'),
  agentRules: false,
  devIndicators: false,
  poweredByHeader: false,
  experimental: { proxyClientMaxBodySize: '100mb' },
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${apiOrigin}/api/:path*` }];
  },
};

export default config;
