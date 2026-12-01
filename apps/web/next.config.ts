import type { NextConfig } from 'next';
import { join } from 'node:path';

const apiOrigin = (process.env.MATRIXARK_API_ORIGIN ?? 'http://127.0.0.1:4000').replace(/\/$/, '');

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: join(__dirname, '../..'),
  agentRules: false,
  devIndicators: false,
  poweredByHeader: false,
  experimental: {
    proxyClientMaxBodySize: '100mb',
    // 打开 B 站浏览器并预填会同步等待页面：正常约 10 秒，登录失效或上传被拒时最多约 50 秒。
    // Next 代理默认 30 秒就断开，用户会收到 504 而不是预填结果里的手动处理提示。
    proxyTimeout: 90_000,
  },
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${apiOrigin}/api/:path*` }];
  },
};

export default config;
