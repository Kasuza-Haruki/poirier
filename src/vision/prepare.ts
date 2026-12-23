import { readFile } from "node:fs/promises";
import sharp from "sharp";

export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_BODY_BYTES = 9 * 1024 * 1024;
export const PLACEHOLDER_MAX_BYTES = 2500;
export const PLACEHOLDER_MAX_DIM = 200;
export const PLACEHOLDER_MAX_STDEV = 6;
export const HIGH_DETAIL_MAX_EDGE = 2048;
export const LOW_DETAIL_MAX_EDGE = 768;
export const FALLBACK_MAX_EDGE = 1024;
export const FALLBACK_JPEG_QUALITY = 80;
export const MIN_CROP_PX = 16;

const JPEG_QUALITY_STEPS = [85, 75, 65, 50] as const;
const JPEG_EDGE_STEPS = [1536, 1024, 768, 512, 256] as const;

export type SupportedImageMime = "image/png" | "image/jpeg" | "image/webp";

export interface CropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PreparedImage {
  base64: string;
  mimeType: SupportedImageMime;
  width: number;
  height: number;
  byteSize: number;
  detail: "high" | "low";
  isPlaceholder: boolean;
}

export interface PrepareImageOptions {
  detail?: "high" | "low" | undefined;
  region?: CropRegion | undefined;
  maxImageBytes?: number | undefined;
  maxBodyBytes?: number | undefined;
}

export interface PrepareFallbackOptions {
  region?: CropRegion | undefined;
  maxBodyBytes?: number | undefined;
}

export interface PlaceholderCheckInput {
  byteSize: number;
  width: number;
  height: number;
  maxChannelStdev?: number | undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function base64ByteLength(rawByteLength: number): number {
  return Math.ceil(rawByteLength / 3) * 4;
}

function formatToMime(format: string | undefined): SupportedImageMime | null {
  switch (format) {
    case "png":
      return "image/png";
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    default:
      return null;
  }
}

function maxChannelStdev(stats: sharp.Stats): number {
  let max = 0;
  for (const ch of stats.channels) {
    if (Number.isFinite(ch.stdev) && ch.stdev > max) {
      max = ch.stdev;
    }
  }
  return max;
}

export function isPlaceholderFromStats(input: PlaceholderCheckInput): boolean {
  if (input.byteSize >= PLACEHOLDER_MAX_BYTES) {
    return false;
  }
  if (input.width <= PLACEHOLDER_MAX_DIM && input.height <= PLACEHOLDER_MAX_DIM) {
    return true;
  }
  if (input.maxChannelStdev !== undefined && input.maxChannelStdev < PLACEHOLDER_MAX_STDEV) {
    return true;
  }
  return false;
}

export async function detectPlaceholder(filePathOrBuffer: string | Buffer): Promise<boolean> {
  const buf =
    typeof filePathOrBuffer === "string"
      ? await readFile(filePathOrBuffer)
      : filePathOrBuffer;
  if (buf.byteLength >= PLACEHOLDER_MAX_BYTES) {
    return false;
  }
  const meta = await sharp(buf).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width <= PLACEHOLDER_MAX_DIM && height <= PLACEHOLDER_MAX_DIM) {
    return true;
  }
  const stats = await sharp(buf).stats();
  return isPlaceholderFromStats({
    byteSize: buf.byteLength,
    width,
    height,
    maxChannelStdev: maxChannelStdev(stats)
  });
}

function computeExtractRect(
  imgWidth: number,
  imgHeight: number,
  region: CropRegion
): sharp.Region {
  if (
    !Number.isFinite(region.x) ||
    !Number.isFinite(region.y) ||
    !Number.isFinite(region.width) ||
    !Number.isFinite(region.height)
  ) {
    throw new Error("Crop region coordinates must be finite numbers");
  }
  const nx = clamp(region.x, 0, 1);
  const ny = clamp(region.y, 0, 1);
  const nw = clamp(region.width, 0, 1);
  const nh = clamp(region.height, 0, 1);

  const minW = Math.min(MIN_CROP_PX, imgWidth);
  const minH = Math.min(MIN_CROP_PX, imgHeight);

  const cropW = Math.min(imgWidth, Math.max(minW, Math.round(nw * imgWidth)));
  const cropH = Math.min(imgHeight, Math.max(minH, Math.round(nh * imgHeight)));
  const left = Math.min(Math.max(0, Math.round(nx * imgWidth)), imgWidth - cropW);
  const top = Math.min(Math.max(0, Math.round(ny * imgHeight)), imgHeight - cropH);

  return { left, top, width: cropW, height: cropH };
}

async function normalizeOrientation(
  inputBuffer: Buffer,
  meta: sharp.Metadata
): Promise<{ buffer: Buffer; width: number; height: number; rotated: boolean }> {
  const needsRotate = meta.orientation !== undefined && meta.orientation > 1;
  if (!needsRotate) {
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width <= 0 || height <= 0) {
      throw new Error("Invalid image dimensions");
    }
    return { buffer: inputBuffer, width, height, rotated: false };
  }
  const rotatedResult = await sharp(inputBuffer)
    .rotate()
    .toBuffer({ resolveWithObject: true });
  return {
    buffer: rotatedResult.data,
    width: rotatedResult.info.width,
    height: rotatedResult.info.height,
    rotated: true
  };
}

function buildCroppedPipeline(
  sourceBuffer: Buffer,
  width: number,
  height: number,
  region: CropRegion | undefined
): sharp.Sharp {
  const pipeline = sharp(sourceBuffer);
  if (region !== undefined) {
    pipeline.extract(computeExtractRect(width, height, region));
  }
  return pipeline;
}

async function encodeWithinBodyLimit(
  sourceBuffer: Buffer,
  sourceWidth: number,
  sourceHeight: number,
  region: CropRegion | undefined,
  initialMaxEdge: number,
  maxBodyBytes: number,
  isPlaceholder: boolean,
  detail: "high" | "low",
  preferredMime: SupportedImageMime | null
): Promise<PreparedImage> {
  if (preferredMime !== null) {
    const pipeline = buildCroppedPipeline(sourceBuffer, sourceWidth, sourceHeight, region);
    pipeline.resize({
      width: initialMaxEdge,
      height: initialMaxEdge,
      fit: "inside",
      withoutEnlargement: true
    });
    if (preferredMime === "image/png") {
      pipeline.png();
    } else if (preferredMime === "image/jpeg") {
      pipeline.flatten({ background: "#ffffff" }).jpeg({ quality: 90 });
    } else {
      pipeline.webp({ quality: 90 });
    }
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    if (base64ByteLength(data.byteLength) <= maxBodyBytes) {
      return {
        base64: data.toString("base64"),
        mimeType: preferredMime,
        width: info.width,
        height: info.height,
        byteSize: data.byteLength,
        detail,
        isPlaceholder
      };
    }
  }

  for (const quality of JPEG_QUALITY_STEPS) {
    const pipeline = buildCroppedPipeline(sourceBuffer, sourceWidth, sourceHeight, region)
      .resize({
        width: initialMaxEdge,
        height: initialMaxEdge,
        fit: "inside",
        withoutEnlargement: true
      })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality });
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    if (base64ByteLength(data.byteLength) <= maxBodyBytes) {
      return {
        base64: data.toString("base64"),
        mimeType: "image/jpeg",
        width: info.width,
        height: info.height,
        byteSize: data.byteLength,
        detail,
        isPlaceholder
      };
    }
  }

  for (const edge of JPEG_EDGE_STEPS) {
    if (edge >= initialMaxEdge) {
      continue;
    }
    for (const quality of [75, 60] as const) {
      const pipeline = buildCroppedPipeline(sourceBuffer, sourceWidth, sourceHeight, region)
        .resize({
          width: edge,
          height: edge,
          fit: "inside",
          withoutEnlargement: true
        })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality });
      const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
      if (base64ByteLength(data.byteLength) <= maxBodyBytes) {
        return {
          base64: data.toString("base64"),
          mimeType: "image/jpeg",
          width: info.width,
          height: info.height,
          byteSize: data.byteLength,
          detail,
          isPlaceholder
        };
      }
    }
  }

  throw new Error(`Prepared image base64 payload exceeds maxBodyBytes (${maxBodyBytes})`);
}

async function readAndValidateImage(
  filePath: string,
  maxImageBytes: number
): Promise<{ buffer: Buffer; meta: sharp.Metadata; isPlaceholder: boolean }> {
  const buffer = await readFile(filePath);
  if (buffer.byteLength === 0) {
    throw new Error(`Image file is empty: ${filePath}`);
  }
  if (buffer.byteLength > maxImageBytes) {
    throw new Error(
      `Image file exceeds maxImageBytes (${buffer.byteLength} > ${maxImageBytes}): ${filePath}`
    );
  }
  const meta = await sharp(buffer).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid image dimensions in: ${filePath}`);
  }
  let isPlaceholder = false;
  if (buffer.byteLength < PLACEHOLDER_MAX_BYTES) {
    if (width <= PLACEHOLDER_MAX_DIM && height <= PLACEHOLDER_MAX_DIM) {
      isPlaceholder = true;
    } else {
      const stats = await sharp(buffer).stats();
      isPlaceholder = isPlaceholderFromStats({
        byteSize: buffer.byteLength,
        width,
        height,
        maxChannelStdev: maxChannelStdev(stats)
      });
    }
  }
  return { buffer, meta, isPlaceholder };
}

export async function prepareImageForModel(
  filePath: string,
  options: PrepareImageOptions = {}
): Promise<PreparedImage> {
  const detail = options.detail ?? "high";
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxEdge = detail === "high" ? HIGH_DETAIL_MAX_EDGE : LOW_DETAIL_MAX_EDGE;

  const { buffer, meta, isPlaceholder } = await readAndValidateImage(filePath, maxImageBytes);
  const oriented = await normalizeOrientation(buffer, meta);
  const originalMime = formatToMime(meta.format);

  if (
    options.region === undefined &&
    !oriented.rotated &&
    originalMime !== null &&
    Math.max(oriented.width, oriented.height) <= maxEdge &&
    base64ByteLength(buffer.byteLength) <= maxBodyBytes
  ) {
    return {
      base64: buffer.toString("base64"),
      mimeType: originalMime,
      width: oriented.width,
      height: oriented.height,
      byteSize: buffer.byteLength,
      detail,
      isPlaceholder
    };
  }

  const targetMime: SupportedImageMime = originalMime ?? "image/png";
  return encodeWithinBodyLimit(
    oriented.buffer,
    oriented.width,
    oriented.height,
    options.region,
    maxEdge,
    maxBodyBytes,
    isPlaceholder,
    detail,
    targetMime
  );
}

export async function prepareDownscaledFallback(
  filePath: string,
  options: PrepareFallbackOptions = {}
): Promise<PreparedImage> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const { buffer, meta, isPlaceholder } = await readAndValidateImage(
    filePath,
    DEFAULT_MAX_IMAGE_BYTES
  );
  const oriented = await normalizeOrientation(buffer, meta);

  const firstAttempt = await buildCroppedPipeline(
    oriented.buffer,
    oriented.width,
    oriented.height,
    options.region
  )
    .resize({
      width: FALLBACK_MAX_EDGE,
      height: FALLBACK_MAX_EDGE,
      fit: "inside",
      withoutEnlargement: true
    })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: FALLBACK_JPEG_QUALITY })
    .toBuffer({ resolveWithObject: true });

  if (base64ByteLength(firstAttempt.data.byteLength) <= maxBodyBytes) {
    return {
      base64: firstAttempt.data.toString("base64"),
      mimeType: "image/jpeg",
      width: firstAttempt.info.width,
      height: firstAttempt.info.height,
      byteSize: firstAttempt.data.byteLength,
      detail: "low",
      isPlaceholder
    };
  }

  return encodeWithinBodyLimit(
    oriented.buffer,
    oriented.width,
    oriented.height,
    options.region,
    FALLBACK_MAX_EDGE,
    maxBodyBytes,
    isPlaceholder,
    "low",
    null
  );
}
