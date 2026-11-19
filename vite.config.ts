import { defineConfig } from "vite";

// base: './' keeps every asset path relative, so dist/ works on GitHub Pages
// under a sub-path such as https://neqro.github.io/izswap/
export default defineConfig({
  base: "./",
  build: { target: "es2022", chunkSizeWarningLimit: 4000 },
});
