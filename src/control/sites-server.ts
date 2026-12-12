import http from "node:http";
import { siteAsset } from "./data-plane.ts";
import type { Store } from "./store.ts";

const publicId = /^[a-f0-9]{32}$/;

export type DynamicSiteRenderer = (request: { publicId: string; path: string }) => Promise<{
  body: Buffer;
  contentType: "text/html; charset=utf-8" | "text/plain; charset=utf-8";
} | null>;

/**
 * Serves site artifacts on a listener that has no management routes, session
 * parsing, or cookie emission. The URL is /sites/:publicId/:assetPath.
 */
export function createSitesServer(store: Store, configuredUrl: string, renderDynamic?: DynamicSiteRenderer): http.Server {
  const siteOrigin = new URL(configuredUrl);
  return http.createServer(async (request, response) => {
    const host = request.headers.host?.toLowerCase();
    if (host !== siteOrigin.host.toLowerCase()) {
      response.writeHead(421, { "cache-control": "no-store" });
      response.end("Site origin required");
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" });
      response.end();
      return;
    }
    const path = new URL(request.url ?? "/", configuredUrl).pathname;
    const match = path.match(/^\/sites\/([a-f0-9]{32})(?:\/(.*))?$/);
    if (!match || !publicId.test(match[1]!)) {
      response.writeHead(404, { "cache-control": "no-store" });
      response.end("Not found");
      return;
    }
    const assetPath = match[2] || "index.html";
    if (renderDynamic) {
      try {
        const dynamic = await renderDynamic({ publicId: match[1]!, path: assetPath });
        if (dynamic) {
          response.writeHead(200, {
            "content-type": dynamic.contentType,
            "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "cache-control": "no-store, must-revalidate",
          });
          if (request.method === "GET") response.end(dynamic.body); else response.end();
          return;
        }
      } catch {
        // Dynamic render errors and concurrency limits are intentionally not
        // reflected to the public site. They reveal neither source nor input.
        response.writeHead(503, { "cache-control": "no-store" });
        response.end("Unavailable");
        return;
      }
    }
    let asset: ReturnType<typeof siteAsset>;
    try { asset = siteAsset(store, match[1]!, assetPath); }
    catch {
      response.writeHead(404, { "cache-control": "no-store" });
      response.end("Not found");
      return;
    }
    if (!asset) {
      response.writeHead(404, { "cache-control": "no-store" });
      response.end("Not found");
      return;
    }
    response.writeHead(200, {
      "content-type": asset.contentType,
      "content-security-policy": asset.csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store, must-revalidate",
    });
    if (request.method === "GET") response.end(asset.body); else response.end();
  });
}
