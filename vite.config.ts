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
    // Keep the license texts for dependencies that are actually shipped in the
    // browser bundle alongside the files served by the control plane.
    license: {
      fileName: "third-party-licenses.txt",
    },
    rolldownOptions: {
      output: {
        postBanner: "/* Bundled dependency licenses: /third-party-licenses.txt */",
      },
    },
  },
});
