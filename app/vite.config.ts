import { defineConfig } from "vite";

// base "./" so the same build works from IPFS gateways and any sub-path
export default defineConfig({
  base: "./",
  build: { target: "es2022" },
  server: { port: 5180 },
});
