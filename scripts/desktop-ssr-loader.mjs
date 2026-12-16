// Shared Vite SSR server config/loader for desktop regression entries. Works on
// the README-supported Node 20.19+ and 22.12+ lines and always closes the server.
import { createServer } from "vite";

export const desktopSsrServerConfig = {
  configFile: false,
  esbuild: { jsx: "automatic" },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
  optimizeDeps: { noDiscovery: true },
};

export async function withDesktopModule(path, run) {
  const server = await createServer(desktopSsrServerConfig);
  try {
    return await run(await server.ssrLoadModule(path));
  } finally {
    await server.close();
  }
}
