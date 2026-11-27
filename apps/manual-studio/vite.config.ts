import { defineConfig } from "vite";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = path.resolve(root, "../..");
const configuredTarget = process.env.CARGO_TARGET_DIR;
const target = configuredTarget
  ? path.isAbsolute(configuredTarget) ? configuredTarget : path.resolve(repoRoot, configuredTarget)
  : path.resolve(repoRoot, "target");
const cli = path.join(target, "debug", process.platform === "win32" ? "manualctl.exe" : "manualctl");
const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

export default defineConfig({
  root,
  base: "./",
  clearScreen: false,
  resolve: {
    dedupe: ["katex"],
    alias: {
      katex: path.resolve(repoRoot, "node_modules/katex"),
    },
  },
  server: { host: "127.0.0.1", port: 5174, strictPort: true },
  build: {
    outDir: "dist",
    target: "es2022",
    emptyOutDir: true,
    // Mermaid distributes a single lazy parser (~670 kB minified) that Rollup
    // cannot split internally. Keep headroom for this upstream module.
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      input: {
        main: path.resolve(root, "index.html"),
        proofreading: path.resolve(root, "proofreading.html"),
        dialog: path.resolve(root, "dialog.html"),
      },
      output: {
        manualChunks(id) {
          const modulePath = id.replaceAll("\\", "/");
          if (modulePath.includes("vite/preload-helper")) return "vite-preload";
          if (!modulePath.includes("/node_modules/")) return;
          const relative = modulePath.split("/node_modules/").at(-1)!;
          const parts = relative.split("/");
          const packageName = parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
          if (packageName === "katex") return "vendor-katex";
          if (
            packageName === "mermaid" ||
            packageName === "@mermaid-js/parser" ||
            packageName === "dagre-d3-es" ||
            packageName === "cytoscape" ||
            packageName === "elkjs" ||
            packageName === "khroma" ||
            packageName === "d3" ||
            packageName.startsWith("d3-")
          ) {
            return "vendor-mermaid";
          }
          if (packageName.startsWith("@xterm/")) return "vendor-xterm";
          if (
            packageName === "codemirror" ||
            packageName.startsWith("@codemirror/") ||
            packageName.startsWith("@lezer/") ||
            packageName === "style-mod" ||
            packageName === "w3c-keyname" ||
            packageName === "crelt" ||
            packageName.startsWith("@marijn/") ||
            packageName.startsWith("@replit/")
          ) {
            return "vendor-codemirror";
          }
          if (
            packageName.startsWith("@milkdown/") ||
            packageName.startsWith("prosemirror-") ||
            packageName.startsWith("remark-") ||
            packageName.startsWith("rehype-") ||
            packageName.startsWith("mdast-") ||
            packageName === "micromark" ||
            packageName.startsWith("micromark-") ||
            packageName === "unified" ||
            packageName.startsWith("unist-") ||
            packageName === "vfile" ||
            packageName.startsWith("vfile-")
          ) {
            return "vendor-milkdown";
          }
          if (
            packageName === "react" ||
            packageName === "react-dom" ||
            packageName === "scheduler" ||
            packageName === "flexlayout-react"
          ) {
            return "vendor-layout";
          }
          return "vendor-misc";
        },
      },
    },
  },
  plugins: [{
    name: "manual-studio-local-development",
    configureServer(server) {
      server.middlewares.use("/__manual/rpc", (request, response) => {
        if (request.method !== "POST" || !request.headers["content-type"]?.startsWith("application/json")) {
          response.statusCode = 405;
          response.end();
          return;
        }
        // This bridge exists only on the loopback development server.
        const origin = request.headers.origin;
        if (origin && !LOOPBACK_ORIGIN.test(origin)) {
          response.statusCode = 403;
          response.end();
          return;
        }
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
          if (body.length > 5_000_000) request.destroy();
        });
        request.on("end", () => {
          try { JSON.parse(body); } catch { response.statusCode = 400; response.end(); return; }
          const child = spawn(cli, ["--request", "-"], {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
          let stdout = "";
          let stderr = "";
          let outputBytes = 0;
          let settled = false;
          const finish = (error: Error | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            response.setHeader("Content-Type", "application/json");
            response.statusCode = error ? 400 : 200;
            response.end(JSON.stringify(error ? { error: stderr.trim() || error.message } : { output: stdout.trimEnd() }));
          };
          const timer = setTimeout(() => {
            child.kill();
            finish(new Error("RPC request timed out"));
          }, 360_000);
          const appendChunk = (targetStream: "stdout" | "stderr", chunk: Buffer) => {
            outputBytes += chunk.length;
            if (outputBytes > 15_000_000) {
              child.kill();
              finish(new Error("maxBuffer exceeded"));
              return;
            }
            const text = chunk.toString("utf8");
            if (targetStream === "stdout") stdout += text;
            else stderr += text;
          };
          child.stdout.on("data", (chunk: Buffer) => appendChunk("stdout", chunk));
          child.stderr.on("data", (chunk: Buffer) => appendChunk("stderr", chunk));
          child.on("error", (error) => finish(error));
          child.on("close", (code, signal) => {
            if (code === 0) finish(null);
            else finish(new Error(stderr.trim() || `manualctl exited with ${signal ?? code}`));
          });
          child.stdin.on("error", () => {});
          child.stdin.end(body);
        });
      });
    },
  }],
});
