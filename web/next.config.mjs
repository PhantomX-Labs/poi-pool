/** @type {import('next').NextConfig} */

// Backend APIs are handled in-process by web/server.js on the same origin/port.
// No external proxy target and no second HTTP server are needed.
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The dashboard must never show a cached pre-cleanup shell before hydration.
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        {key: 'Cache-Control', value: 'no-store, no-cache, must-revalidate, max-age=0'},
        {key: 'Pragma', value: 'no-cache'},
        {key: 'Expires', value: '0'},
      ],
    }];
  },
};

export default nextConfig;
