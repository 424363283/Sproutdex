import { cp, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin, type ProxyOptions, type ResolvedConfig } from 'vite';

const gateway = process.env.DEX_GATEWAY || 'http://127.0.0.1:8080';
const ops = process.env.SPROUT_OPS_URL || 'http://127.0.0.1:8081';
const push: ProxyOptions = {
  target: process.env.SPROUT_PUSH_URL || 'http://127.0.0.1:8086',
  ws: true,
  configure(server) {
    server.on('proxyReqWs', request => {
      request.removeHeader('cookie');
      request.removeHeader('authorization');
    });
  },
};
const proxy = {
  '/v1/push/ws': push,
  '/v1/session': { target: ops },
  '/v1/funding/transfers': { target: ops },
  '/v1/announcements': { target: ops },
  '/v1/inbox': { target: ops },
  '/v1/events': { target: ops },
  '/v1/real-events': { target: ops },
  '/v1': { target: gateway, ws: true },
  '/healthz': { target: gateway },
};

function developmentProxy(mode: string) {
  const { SPROUT_DEV_ANNOUNCEMENTS_ORIGIN: target } = loadEnv(mode, process.cwd(), 'SPROUT_DEV_');
  if (!target) return proxy;
  const origin = new URL(target).origin;
  const publicAnnouncements: ProxyOptions = {
    target: origin, changeOrigin: true, headers: { origin },
    configure(server) {
      server.on('proxyReq', request => {
        request.removeHeader('cookie');
        request.removeHeader('authorization');
      });
    },
  };
  return { ...proxy, '/v1/announcements': publicAnnouncements };
}

function terminalAssets(): Plugin {
  let config: ResolvedConfig;
  return {
    name: 'vector-terminal-assets',
    apply: 'build',
    configResolved(value) { config = value; },
    async writeBundle() {
      const output = resolve(config.root, config.build.outDir);
      await mkdir(output, { recursive: true });
      await Promise.all(['charting_library', 'vector-chart.css', 'vector-theme.css', 'vector-fonts.css', 'vector-fonts'].map(asset =>
        cp(resolve(config.publicDir, asset), resolve(output, asset), { recursive: true }),
      ));
      await Promise.all([
        cp(resolve(config.root, 'src/vendor/dissolve/LICENSE'), resolve(output, 'dissolve-LICENSE.txt')),
        cp(resolve(config.root, 'src/wallet-icons/LICENSE'), resolve(output, 'rainbowkit-icons-LICENSE.txt')),
        cp(resolve(config.root, 'node_modules/antd/LICENSE'), resolve(output, 'antd-LICENSE.txt')),
        cp(resolve(config.root, 'node_modules/animate.css/LICENSE'), resolve(output, 'animate.css-LICENSE.txt')),
        cp(resolve(config.root, 'node_modules/react-grid-layout/LICENSE'), resolve(output, 'react-grid-layout-LICENSE.txt')),
        cp(resolve(config.root, 'node_modules/@tanstack/react-virtual/LICENSE'), resolve(output, 'tanstack-virtual-LICENSE.txt')),
      ]);
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), terminalAssets()],
  server: { proxy: developmentProxy(mode) },
  preview: { proxy },
  build: {
    copyPublicDir: false,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react-dom/client'],
        },
      },
    },
  },
}));
