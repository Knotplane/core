import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "web",
  plugins: [react()],
  server: {
    proxy: {
      "/api": process.env.KNOTPLANE_CONTROL_URL ?? "http://127.0.0.1:4310",
    },
  },
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    sourcemap: false,
  },
});
