import fs from "fs";
import path from "path";

/**
 * Empirically grounded guardrails for host_read_image (Rung 2 H-1 probe):
 * - Real high-DPI game screenshots in production are 350 KB - 1.65 MB (up to ~1640x2360).
 * - H-1 verified a 991 KB (780x1688) PNG encodes in ~2.9s TTFT / 4.8s total at ~729 prompt tokens.
 * - 4 MB / 4096px / 8 MP admits all real viewport screenshots while blocking multi-tens-of-MB
 *   raw dumps or huge stitched full-page captures with an actionable error the model can act on.
 */
export const MAX_IMAGE_READ_BYTES = 4 * 1024 * 1024; // 4 MB
export const MAX_IMAGE_DIMENSION = 4096;
export const MAX_IMAGE_PIXELS = 8_388_608; // 8 MP (e.g. 3840x2160)

export type SupportedImageMimeType = "image/png" | "image/jpeg";

const EXT_TO_MIME: Record<string, SupportedImageMimeType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

export interface HostImageLimits {
  maxBytes?: number;
  maxDimension?: number;
  maxPixels?: number;
}

export interface HostImageReadResult {
  success: boolean;
  path?: string;
  resolvedPath?: string;
  mimeType?: SupportedImageMimeType;
  bytes?: number;
  width?: number;
  height?: number;
  base64?: string;
  error?: string;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPngSignature(buf: Buffer): boolean {
  if (buf.length < 24) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (!isPngSignature(buf)) return null;
  const chunkType = buf.toString("ascii", 12, 16);
  if (chunkType !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 1 < buf.length) {
    if (buf[offset] !== 0xff) return null;
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) return null;
    const marker = buf[offset];
    offset += 1;

    // EOI or SOS (image scan data follows SOS)
    if (marker === 0xd9 || marker === 0xda) return null;
    // Standalone markers without a 2-byte length field
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    if (offset + 2 > buf.length) return null;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buf.length) return null;

    if (isJpegSofMarker(marker)) {
      if (segmentLength < 7 || offset + 7 > buf.length) return null;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }

    offset += segmentLength;
  }
  return null;
}

export function parseImageDimensions(
  buf: Buffer,
  mimeType: SupportedImageMimeType
): { width: number; height: number } | null {
  if (mimeType === "image/png") {
    return parsePngDimensions(buf);
  }
  return parseJpegDimensions(buf);
}

export function readHostImage(
  rawPath: string,
  effectiveCwd: string,
  limits: HostImageLimits = {}
): HostImageReadResult {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    return {
      success: false,
      error: "path is required for host_read_image (provide a PNG or JPEG file path).",
    };
  }

  const maxBytes =
    typeof limits.maxBytes === "number" && Number.isFinite(limits.maxBytes) && limits.maxBytes > 0
      ? Math.floor(limits.maxBytes)
      : MAX_IMAGE_READ_BYTES;
  const maxDimension =
    typeof limits.maxDimension === "number" &&
    Number.isFinite(limits.maxDimension) &&
    limits.maxDimension > 0
      ? Math.floor(limits.maxDimension)
      : MAX_IMAGE_DIMENSION;
  const maxPixels =
    typeof limits.maxPixels === "number" &&
    Number.isFinite(limits.maxPixels) &&
    limits.maxPixels > 0
      ? Math.floor(limits.maxPixels)
      : MAX_IMAGE_PIXELS;

  const resolvedPath = path.isAbsolute(trimmed) ? trimmed : path.resolve(effectiveCwd, trimmed);

  if (!fs.existsSync(resolvedPath)) {
    return {
      success: false,
      error: `Image file not found: ${trimmed}. Verify the path and capture/generate the screenshot before calling host_read_image.`,
    };
  }

  const stats = fs.statSync(resolvedPath);
  if (stats.isDirectory()) {
    return {
      success: false,
      error: `Path is a directory, not an image file: ${trimmed}. Pass a specific .png, .jpg, or .jpeg file path.`,
    };
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const mimeType = EXT_TO_MIME[ext];
  if (!mimeType) {
    return {
      success: false,
      error: `Unsupported image format "${ext || "(none)"}" for ${trimmed}. host_read_image supports .png, .jpg, and .jpeg files.`,
    };
  }

  if (stats.size === 0) {
    return {
      success: false,
      error: `Image file is empty (0 bytes): ${trimmed}. Re-capture the screenshot and call host_read_image again.`,
    };
  }

  if (stats.size > maxBytes) {
    const maxMb = (maxBytes / (1024 * 1024)).toFixed(1);
    const actualMb = (stats.size / (1024 * 1024)).toFixed(2);
    return {
      success: false,
      error: `Image exceeds size limit: ${trimmed} is ${stats.size} bytes (${actualMb} MB; limit is ${maxBytes} bytes / ${maxMb} MB). Downscale or re-encode the image (e.g. resize to <=1280px or JPEG quality 85 via Pillow/Sharp or capture a viewport screenshot) and call host_read_image again.`,
    };
  }

  const rawBuf = fs.readFileSync(resolvedPath);
  const dims = parseImageDimensions(rawBuf, mimeType);
  if (!dims) {
    return {
      success: false,
      error: `Invalid or corrupted ${mimeType} image: ${trimmed} (header signature or dimensions could not be parsed). Re-save a valid PNG or JPEG and call host_read_image again.`,
    };
  }

  const pixels = dims.width * dims.height;
  if (dims.width > maxDimension || dims.height > maxDimension || pixels > maxPixels) {
    return {
      success: false,
      error: `Image exceeds dimension limit: ${trimmed} is ${dims.width}x${dims.height} (${pixels} pixels; limit is <=${maxDimension}px per side and <=${maxPixels} total pixels). Downscale or crop the screenshot (e.g. resize to <=1280px wide via Pillow/Sharp or use a viewport capture instead of fullPage) and call host_read_image again.`,
    };
  }

  return {
    success: true,
    path: trimmed,
    resolvedPath,
    mimeType,
    bytes: rawBuf.length,
    width: dims.width,
    height: dims.height,
    base64: rawBuf.toString("base64"),
  };
}
