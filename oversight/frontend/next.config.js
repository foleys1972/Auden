/** @type {import('next').NextConfig} */
const path = require('path')

const nextConfig = {
  reactStrictMode: true,
  // The desktop package is a static export. The dev server is not, so a call
  // can be opened by its id without being listed in advance.
  ...(process.env.NODE_ENV === 'production' ? { output: 'export' } : {}),
  env: {
    // The dev server (port 3000) calls the backend on port 8000. The production
    // export is served by the backend itself, so it calls whatever address it
    // was opened on: an empty base makes every API path relative. Setting
    // NEXT_PUBLIC_API_URL at build time still overrides both.
    NEXT_PUBLIC_API_URL:
      process.env.NEXT_PUBLIC_API_URL ?? (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:8000'),
  },
  webpack: (config, { isServer }) => {
    // Fix case sensitivity warnings on Windows
    config.resolve.symlinks = false
    // Normalize paths to prevent case sensitivity issues
    config.resolve.modules = [
      path.resolve(__dirname, 'node_modules'),
      'node_modules',
    ]
    return config
  },
}

module.exports = nextConfig

