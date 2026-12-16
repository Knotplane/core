import { readFile, stat } from "node:fs/promises";
import { chromium } from "playwright-core";
import sharp from "sharp";

type Request = {
  kind: "image" | "browser";
  input: string;
  format: "png" | "jpeg" | "webp" | "avif" | "pdf";
  width?: number;
  height?: number;
  fit?: "cover" | "contain" | "inside" | "outside";
  quality?: number;
  url?: string;
};
const maxInput = 4 * 1024 * 1024;
const maxOutput = 8 * 1024 * 1024;

function valid(value: unknown): Request {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Media request is invalid");
  }
  const input = value as Record<string, unknown>;
  if (
    (input.kind !== "image" && input.kind !== "browser") ||
    typeof input.input !== "string" || !/^[A-Za-z0-9_-]+$/.test(input.input)
  ) throw new Error("Media request is invalid");
  const body = Buffer.from(input.input, "base64url");
  if (
    !body.length || body.length > maxInput ||
    body.toString("base64url") !== input.input
  ) throw new Error("Media input is invalid");
  if (!["png", "jpeg", "webp", "avif", "pdf"].includes(String(input.format))) {
    throw new Error("Media format is invalid");
  }
  if (input.kind === "image" && input.format === "pdf") {
    throw new Error("Image format is invalid");
  }
  if (
    input.kind === "browser" &&
    !["png", "jpeg", "webp", "pdf"].includes(String(input.format))
  ) throw new Error("Browser format is invalid");
  for (const key of ["width", "height", "quality"] as const) {
    if (
      input[key] !== undefined &&
      (!Number.isInteger(input[key]) || Number(input[key]) < 1 ||
        Number(input[key]) > (key === "quality" ? 100 : 4096))
    ) throw new Error(`${key} is invalid`);
  }
  if (
    input.fit !== undefined &&
    !["cover", "contain", "inside", "outside"].includes(String(input.fit))
  ) throw new Error("fit is invalid");
  if (
    input.kind === "browser" &&
    (typeof input.url !== "string" || input.url.length > 2048)
  ) throw new Error("Browser URL is invalid");
  return input as Request;
}

async function waitInput(path: string): Promise<Buffer> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      const info = await stat(path);
      if (info.isFile() && info.size <= maxInput * 2) return readFile(path);
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Media input was not staged");
}
async function transform(
  request: Request,
): Promise<{ body: Buffer; contentType: string }> {
  const source = Buffer.from(request.input, "base64url");
  if (request.kind === "image") {
    let pipeline = sharp(source, {
      failOn: "error",
      limitInputPixels: 32_000_000,
      sequentialRead: true,
    }).rotate();
    if (request.width || request.height) {
      pipeline = pipeline.resize({
        width: request.width,
        height: request.height,
        fit: request.fit ?? "inside",
        withoutEnlargement: true,
      });
    }
    const quality = request.quality ?? 82;
    const body = request.format === "png"
      ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
      : request.format === "jpeg"
      ? await pipeline.jpeg({ quality, mozjpeg: true }).toBuffer()
      : request.format === "webp"
      ? await pipeline.webp({ quality }).toBuffer()
      : await pipeline.avif({ quality }).toBuffer();
    return { body, contentType: `image/${request.format}` };
  }
  const executablePath = process.env.KNOTPLANE_BROWSER_EXECUTABLE || undefined;
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: [
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * 0.0.0.0, EXCLUDE localhost",
    ],
  });
  try {
    const page = await browser.newPage({
      viewport: { width: request.width ?? 1280, height: request.height ?? 720 },
      javaScriptEnabled: false,
    });
    await page.route("**/*", (route) => route.abort());
    await page.setContent(source.toString("utf8"), {
      waitUntil: "domcontentloaded",
      timeout: 5_000,
    });
    const capture = request.format === "pdf"
      ? await page.pdf({
        printBackground: true,
        width: `${request.width ?? 1280}px`,
        height: `${request.height ?? 720}px`,
      })
      : await page.screenshot({
        type: request.format === "jpeg" ? "jpeg" : "png",
        quality: request.format === "jpeg" ? request.quality ?? 82 : undefined,
        fullPage: true,
      });
    const body = request.format === "webp"
      ? await sharp(capture).webp({ quality: request.quality ?? 82 }).toBuffer()
      : Buffer.from(capture);
    return {
      body,
      contentType: request.format === "pdf"
        ? "application/pdf"
        : `image/${request.format}`,
    };
  } finally {
    await browser.close();
  }
}

const inputPath = process.argv[2] ?? "/work/input.json";
try {
  const request = valid(
    JSON.parse((await waitInput(inputPath)).toString("utf8")),
  );
  const result = await transform(request);
  if (result.body.length > maxOutput) {
    throw new Error("Media output exceeds the configured size limit");
  }
  process.stdout.write(
    JSON.stringify({
      body: result.body.toString("base64url"),
      contentType: result.contentType,
    }),
  );
} catch (error) {
  process.stdout.write(
    JSON.stringify({
      error: error instanceof Error ? error.message : "Media worker failed",
    }),
  );
  process.exitCode = 1;
}
