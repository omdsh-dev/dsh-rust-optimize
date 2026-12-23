import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { Context } from "@deepseek-ai/cordis";
import { AttachmentError } from "@deepseek-ai/dsh-attachment";
import type { FileAttachmentRef, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { AttachmentId } from "@deepseek-ai/dsh-attachment/types";
import { brandString } from "@deepseek-ai/dsh-brand";
import { afterEach, describe, expect, it, vi } from "vitest";
import RustAttachmentStore, {
  CompressionLimiter,
  canPassThroughNormalization,
  detectImage,
  fileLeafName,
  probeImage,
  requestImageVariantId,
  type NormalizationPolicy,
} from "../src/attachment-image.ts";
import { isNativeLoaded } from "../src/native.ts";

const NATIVE_AVAILABLE = isNativeLoaded();
const tempHomes: string[] = [];

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-ropt-attach-parity-"));
  tempHomes.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempHomes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

// ---------------------------------------------------------------------------
// Pure-Node synthetic PNG / GIF / EXIF-JPEG fixture builders (zero `sharp`!)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = (CRC32_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function makePng(
  width: number,
  height: number,
  options?: {
    alpha?: boolean;
    alphaValue?: number;
    noisy?: boolean;
    bitDepth?: 8 | 16;
    extraChunks?: Array<{ type: string; data: Uint8Array }>;
  },
): Uint8Array {
  const alpha = options?.alpha ?? false;
  const bitDepth = options?.bitDepth ?? 8;
  const channels = alpha ? 4 : 3;
  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const stride = width * channels * bytesPerSample;
  const raw = new Uint8Array(height * (1 + stride));

  let state = 0x2545f491;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + stride);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * channels * bytesPerSample;
      let r = 12;
      let g = 180;
      let b = 64;
      let a = options?.alphaValue ?? 128;
      if (options?.noisy) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        r = state & 0xff;
        g = (state >>> 8) & 0xff;
        b = (state >>> 16) & 0xff;
        if (options.alphaValue === undefined) a = (x + y) & 0xff;
      }
      if (bitDepth === 8) {
        raw[px] = r;
        raw[px + 1] = g;
        raw[px + 2] = b;
        if (alpha) raw[px + 3] = a;
      } else {
        raw[px] = r;
        raw[px + 1] = r;
        raw[px + 2] = g;
        raw[px + 3] = g;
        raw[px + 4] = b;
        raw[px + 5] = b;
        if (alpha) {
          raw[px + 6] = a;
          raw[px + 7] = a;
        }
      }
    }
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = bitDepth;
  ihdr[9] = alpha ? 6 : 2; // RGBA or RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  const chunks: Uint8Array[] = [signature, pngChunk("IHDR", ihdr)];
  for (const extra of options?.extraChunks ?? []) {
    chunks.push(pngChunk(extra.type, extra.data));
  }
  chunks.push(pngChunk("IDAT", new Uint8Array(deflateSync(raw))));
  chunks.push(pngChunk("IEND", new Uint8Array(0)));
  return concatBytes(chunks);
}

function makeGif(frames: 1 | 2): Uint8Array {
  const header = Buffer.from("47494638396101000100800000000000ffffff", "hex");
  const frame = Buffer.from("21f90401000000002c0000000001000100000202440100", "hex");
  const trailer = Buffer.from("3b", "hex");
  return Uint8Array.from(
    frames === 2
      ? Buffer.concat([header, frame, frame, trailer])
      : Buffer.concat([header, frame, trailer]),
  );
}

function injectJpegExifOrientation(jpeg: Uint8Array, orientation: number): Uint8Array {
  const app1 = Buffer.alloc(6 + 8 + 2 + 12 + 4);
  app1.write("Exif\0\0", 0, "ascii");
  app1.write("II", 6, "ascii");
  app1.writeUInt16LE(42, 8);
  app1.writeUInt32LE(8, 10); // IFD0 offset
  app1.writeUInt16LE(1, 14); // 1 entry
  app1.writeUInt16LE(0x0112, 16); // Orientation tag
  app1.writeUInt16LE(3, 18); // SHORT
  app1.writeUInt32LE(1, 20); // count = 1
  app1.writeUInt16LE(orientation, 24);
  app1.writeUInt32LE(0, 28); // next IFD = 0

  const segHeader = Buffer.alloc(4);
  segHeader[0] = 0xff;
  segHeader[1] = 0xe1;
  segHeader.writeUInt16BE(app1.length + 2, 2);

  return concatBytes([jpeg.subarray(0, 2), segHeader, app1, jpeg.subarray(2)]);
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// ---------------------------------------------------------------------------
// Pure-Node & cross-mode invariants (always run, with or without native)
// ---------------------------------------------------------------------------

describe("RustAttachmentStore pure-Node invariants & verbatim file storage", () => {
  it("never loads sharp or libvips into Node.js module cache", () => {
    const req = createRequire(import.meta.url);
    const loadedKeys = Object.keys(req.cache);
    expect(loadedKeys.some((k) => /(?:^|[\\/])sharp(?:[\\/]|$)/.test(k))).toBe(false);
    const moduleList = (process as unknown as { moduleLoadList?: string[] }).moduleLoadList ?? [];
    expect(moduleList.some((m) => m.includes("sharp") || m.includes("libvips"))).toBe(false);
  });

  it("validates all 12 config fields and matches upstream defaults", async () => {
    const dshHome = await makeHome();
    const store = new RustAttachmentStore(new Context(), { dshHome });
    expect(store.root).toBe(join(dshHome, "attachments", "v1"));
    expect(store.imageLimits).toEqual({
      maxImageBytes: 50 * 1024 * 1024,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 200 * 1024 * 1024,
      maxImagePixels: 64_000_000,
      maxImageDimension: 65_535,
      mediaTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
    });
    expect(store.normalizationPolicy).toEqual({
      maxPixels: 2048 * 2048,
      maxDimension: 8192,
      maxBytes: 4 * 1024 * 1024,
    });
    expect(store.imageCompressionConcurrency).toBe(2);

    expect(
      () => new RustAttachmentStore(new Context(), { dshHome, requestImageMinShrinkFactor: 1 }),
    ).toThrow("requestImageMinShrinkFactor");
    expect(
      () => new RustAttachmentStore(new Context(), { dshHome, requestImageByteHeadroom: 0 }),
    ).toThrow("requestImageByteHeadroom");
    expect(
      () => new RustAttachmentStore(new Context(), { dshHome, imageCompressionConcurrency: 9 }),
    ).toThrow("imageCompressionConcurrency");
  });

  it("produces byte-identical request-image-v7 variantId hashes", () => {
    const ref: ImageAttachmentRef = {
      attachmentId: brandString<AttachmentId>(`sha256:${"a".repeat(64)}`),
      mediaType: "image/png",
      bytes: 1234,
      width: 64,
      height: 32,
    };
    const target = { width: 22, height: 11, maxImageBytes: 4096, imageTargetBytes: 1024 };
    const policy = { minShrinkFactor: 1.1, byteHeadroom: 0.95 };
    const expectedJson = JSON.stringify({
      transformVersion: "request-image-v7",
      attachmentId: ref.attachmentId,
      targetWidth: target.width,
      targetHeight: target.height,
      maxImageBytes: target.maxImageBytes,
      imageTargetBytes: target.imageTargetBytes,
      resize: { minShrinkFactor: policy.minShrinkFactor, byteHeadroom: policy.byteHeadroom },
      encoding: {
        webpQualities: [85, 75, 60],
        webpEffort: 0,
        jpegQualities: [85, 75, 60],
        order: ["alpha:webp", "opaque:jpeg"],
        colourspace: "srgb",
      },
    });
    expect(String(requestImageVariantId(ref, target, policy))).toBe(
      `sha256:${sha256Hex(expectedJson)}`,
    );
  });

  it("sanitizes file leaf names including Windows device names, path prefixes, and UTF-8 bounds", () => {
    expect(fileLeafName(undefined)).toBe("file");
    expect(fileLeafName("")).toBe("file");
    expect(fileLeafName(".")).toBe("file");
    expect(fileLeafName("..")).toBe("file");
    expect(fileLeafName("C:\\Users\\alice\\docs\\report.pdf")).toBe("report.pdf");
    expect(fileLeafName("/etc/passwd")).toBe("passwd");
    expect(fileLeafName("CON")).toBe("_CON");
    expect(fileLeafName("nul.txt")).toBe("_nul.txt");
    expect(fileLeafName("LPT1.log")).toBe("_LPT1.log");
    expect(fileLeafName("com9 .bin")).toBe("_com9 .bin");
    expect(fileLeafName('a<b>c:d"e|f?g*h.txt')).toBe("a_b_c_d_e_f_g_h.txt");
    expect(fileLeafName("trailing...  ")).toBe("trailing");
    expect(Buffer.byteLength(fileLeafName("é".repeat(200)))).toBeLessThanOrEqual(255);
  });

  it("saves, streams, reads, deduplicates, and verifies verbatim files on disk", async () => {
    const dshHome = await makeHome();
    const store = new RustAttachmentStore(new Context(), { dshHome });
    const payload = Uint8Array.from([0, 1, 2, 3, 250, 251, 252, 255]);

    const ref = await store.saveFile({ data: payload, name: "C:\\secret\\CON.bin" });
    expect(ref.name).toBe("_CON.bin");
    expect(ref.bytes).toBe(payload.byteLength);
    expect(String(ref.attachmentId)).toBe(`sha256:${sha256Hex(payload)}`);

    const hostPath = store.fileHostPath(ref);
    const hex = String(ref.attachmentId).slice("sha256:".length);
    expect(hostPath).toBe(join(store.root, "files", hex.slice(0, 2), hex, "_CON.bin"));
    await expect(readFile(hostPath)).resolves.toEqual(Buffer.from(payload));
    if (process.platform !== "win32") {
      const st = await stat(hostPath);
      expect(st.mode & 0o777).toBe(0o400);
    }

    // Stream save with different display name shares canonical file-object
    async function* chunks(): AsyncIterable<Uint8Array> {
      yield payload.subarray(0, 3);
      yield payload.subarray(3);
    }
    const streamedRef = await store.saveFileStream({
      data: chunks(),
      name: "/tmp/other-alias.bin",
    });
    expect(streamedRef.attachmentId).toBe(ref.attachmentId);
    expect(streamedRef.name).toBe("other-alias.bin");

    // Stream read back verbatim
    const collected: Buffer[] = [];
    for await (const chunk of store.readFileStream(streamedRef)) {
      collected.push(Buffer.from(chunk));
    }
    expect(Uint8Array.from(Buffer.concat(collected))).toEqual(payload);

    // Missing file -> ATTACHMENT_NOT_FOUND
    const missingRef: FileAttachmentRef = {
      attachmentId: brandString<AttachmentId>(`sha256:${"0".repeat(64)}`),
      name: "missing.bin",
      bytes: 4,
    };
    const readMissing = async (): Promise<void> => {
      for await (const _chunk of store.readFileStream(missingRef)) {
        // unreachable
      }
    };
    await expect(readMissing()).rejects.toMatchObject({ code: "ATTACHMENT_NOT_FOUND" });

    // Corrupted ref bytes -> ATTACHMENT_CORRUPT
    const wrongSizeRef: FileAttachmentRef = { ...ref, bytes: ref.bytes + 1 };
    const readWrongSize = async (): Promise<void> => {
      for await (const _chunk of store.readFileStream(wrongSizeRef)) {
        // consume
      }
    };
    await expect(readWrongSize()).rejects.toMatchObject({ code: "ATTACHMENT_CORRUPT" });

    // Invalid ref -> INVALID_ATTACHMENT_REF
    expect(() =>
      store.fileHostPath({
        attachmentId: brandString<AttachmentId>("not-a-sha256"),
        name: "a.bin",
        bytes: 1,
      }),
    ).toThrow(AttachmentError);
  });

  it("enforces canPassThroughNormalization rules identically to upstream", () => {
    const policy: NormalizationPolicy = {
      maxPixels: 2048 * 2048,
      maxDimension: 8192,
      maxBytes: 4 * 1024 * 1024,
    };
    const clean = {
      animated: false,
      carriesMetadata: false,
      depth: "uchar",
      space: "srgb",
      hasAlpha: false,
    };
    expect(
      canPassThroughNormalization({ mediaType: "image/png", width: 8192, height: 4, ...clean }, 100, policy),
    ).toBe(true);
    expect(
      canPassThroughNormalization({ mediaType: "image/gif", width: 4, height: 4, ...clean }, 100, policy),
    ).toBe(false);
    expect(
      canPassThroughNormalization(
        { mediaType: "image/webp", width: 4, height: 4, ...clean, animated: true },
        100,
        policy,
      ),
    ).toBe(false);
    expect(
      canPassThroughNormalization(
        { mediaType: "image/jpeg", width: 4, height: 4, ...clean, carriesMetadata: true },
        100,
        policy,
      ),
    ).toBe(false);
    expect(
      canPassThroughNormalization(
        { mediaType: "image/png", width: 4, height: 4, ...clean, depth: "ushort", space: "rgb16" },
        100,
        policy,
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Native Rust image codec parity suite (runs whenever Rust addon is loaded)
// ---------------------------------------------------------------------------

describe("RustAttachmentStore native Rust image engine parity", () => {
  it("passes through clean in-budget opaque PNG and normalizes oversized/metadata/16-bit PNG to JPEG", async () => {
    if (!NATIVE_AVAILABLE) return;

    const dshHome = await makeHome();
    const store = new RustAttachmentStore(new Context(), {
      dshHome,
      normalizedImageMaxDimension: 16,
    });

    // 1. Clean in-budget opaque PNG passes through byte-identically
    const cleanPng = makePng(12, 8);
    const cleanRef = await store.saveImage({
      data: cleanPng,
      mediaType: "image/png",
      name: "C:\\dir\\clean.png",
    });
    expect(cleanRef.mediaType).toBe("image/png");
    expect(cleanRef.width).toBe(12);
    expect(cleanRef.height).toBe(8);
    expect(cleanRef.name).toBe("clean.png");
    expect(cleanRef.originalDimensions).toBeUndefined();
    const cleanStored = await store.readImage(cleanRef);
    expect(cleanStored.data).toEqual(cleanPng);
    if (process.platform !== "win32") {
      const st = await stat(store.imageHostPath(cleanRef));
      expect(st.mode & 0o777).toBe(0o400);
    }

    // 2. Oversized opaque PNG normalizes to JPEG with originalDimensions recorded
    const bigPng = makePng(32, 16);
    const bigRef = await store.saveImage({ data: bigPng, mediaType: "image/png" });
    expect(bigRef.mediaType).toBe("image/jpeg");
    expect(bigRef.width).toBe(16);
    expect(bigRef.height).toBe(8);
    expect(bigRef.originalDimensions).toEqual({ width: 32, height: 16 });
    const bigStored = await store.readImage(bigRef);
    await expect(detectImage(bigStored.data)).resolves.toMatchObject({
      mediaType: "image/jpeg",
      width: 16,
      height: 8,
      carriesMetadata: false,
      depth: "uchar",
      space: "srgb",
      hasAlpha: false,
    });

    // 3. In-budget PNG carrying tEXt metadata is re-encoded and metadata is stripped
    const metaPng = makePng(8, 8, {
      extraChunks: [{ type: "tEXt", data: Buffer.from("Comment\0secret-tag") }],
    });
    await expect(probeImage(metaPng)).resolves.toMatchObject({ carriesMetadata: true });
    const metaRef = await store.saveImage({ data: metaPng, mediaType: "image/png" });
    expect(metaRef.mediaType).toBe("image/jpeg");
    expect(metaRef.originalDimensions).toBeUndefined();
    const metaStored = await store.readImage(metaRef);
    await expect(detectImage(metaStored.data)).resolves.toMatchObject({ carriesMetadata: false });

    // 4. 16-bit PNG is converted to 8-bit sRGB
    const png16 = makePng(8, 6, { bitDepth: 16 });
    await expect(detectImage(png16)).resolves.toMatchObject({ depth: "ushort", space: "rgb16" });
    const ref16 = await store.saveImage({ data: png16, mediaType: "image/png" });
    expect(ref16.mediaType).toBe("image/jpeg");
    await expect(detectImage((await store.readImage(ref16)).data)).resolves.toMatchObject({
      depth: "uchar",
      space: "srgb",
    });

    // Confirm sharp was STILL never loaded!
    const req = createRequire(import.meta.url);
    expect(Object.keys(req.cache).some((k) => /(?:^|[\\/])sharp(?:[\\/]|$)/.test(k))).toBe(false);
  });

  it("normalizes alpha PNG to WebP preserving transparency and accepts opaque-alpha omission", async () => {
    if (!NATIVE_AVAILABLE) return;

    const dshHome = await makeHome();
    const store = new RustAttachmentStore(new Context(), {
      dshHome,
      normalizedImageMaxDimension: 16,
    });

    const alphaPng = makePng(32, 16, { alpha: true, alphaValue: 120 });
    const alphaRef = await store.saveImage({ data: alphaPng, mediaType: "image/png" });
    expect(alphaRef.mediaType).toBe("image/webp");
    expect(alphaRef.width).toBe(16);
    expect(alphaRef.height).toBe(8);
    expect(alphaRef.originalDimensions).toEqual({ width: 32, height: 16 });
    await expect(detectImage((await store.readImage(alphaRef)).data)).resolves.toMatchObject({
      mediaType: "image/webp",
      hasAlpha: true,
      depth: "uchar",
      space: "srgb",
    });

    // All-opaque RGBA PNG: libwebp may omit the all-opaque alpha plane
    const opaqueRgbaPng = makePng(32, 16, { alpha: true, alphaValue: 255, noisy: true });
    const opaqueRef = await store.saveImage({ data: opaqueRgbaPng, mediaType: "image/png" });
    expect(opaqueRef.mediaType).toBe("image/webp");
    expect(opaqueRef.width).toBe(16);
    expect(opaqueRef.height).toBe(8);
  });

  it("always re-encodes single-frame and animated GIFs to single-frame WebP", async () => {
    if (!NATIVE_AVAILABLE) return;

    const dshHome = await makeHome();
    const store = new RustAttachmentStore(new Context(), { dshHome });

    for (const frames of [1, 2] as const) {
      const gif = makeGif(frames);
      await expect(detectImage(gif)).resolves.toMatchObject({
        mediaType: "image/gif",
        animated: frames === 2,
        hasAlpha: true,
      });
      const ref = await store.saveImage({ data: gif, mediaType: "image/gif" });
      expect(ref.mediaType).toBe("image/webp");
      const stored = await store.readImage(ref);
      await expect(detectImage(stored.data)).resolves.toMatchObject({
        mediaType: "image/webp",
        animated: false,
        carriesMetadata: false,
      });
    }
  });

  it("transposes EXIF orientation=6 JPEG and strips metadata on normalization", async () => {
    if (!NATIVE_AVAILABLE) return;

    const dshHome = await makeHome();
    const store = new RustAttachmentStore(new Context(), {
      dshHome,
      normalizedImageMaxDimension: 16,
    });

    // Produce a clean 16x8 JPEG by normalizing a 32x16 opaque PNG
    const seedRef = await store.saveImage({ data: makePng(32, 16), mediaType: "image/png" });
    const cleanJpeg = (await store.readImage(seedRef)).data;
    const orientedJpeg = injectJpegExifOrientation(cleanJpeg, 6);

    await expect(detectImage(orientedJpeg)).resolves.toMatchObject({
      mediaType: "image/jpeg",
      width: 8,
      height: 16,
      carriesMetadata: true,
    });

    const orientedRef = await store.saveImage({ data: orientedJpeg, mediaType: "image/jpeg" });
    expect(orientedRef.mediaType).toBe("image/jpeg");
    expect(orientedRef.width).toBe(8);
    expect(orientedRef.height).toBe(16);
    expect(orientedRef.originalDimensions).toBeUndefined();

    const stored = await store.readImage(orientedRef);
    await expect(detectImage(stored.data)).resolves.toMatchObject({
      mediaType: "image/jpeg",
      width: 8,
      height: 16,
      carriesMetadata: false,
    });
  });

  it("enforces all admission, storage, and integrity error codes", async () => {
    if (!NATIVE_AVAILABLE) return;

    const dshHome = await makeHome();
    const store = new RustAttachmentStore(new Context(), {
      dshHome,
      maxImageBytes: 2048,
      maxImagePixels: 100,
      maxImageDimension: 12,
      maxImagesPerMessage: 2,
    });

    const validPng = makePng(10, 6);

    // INVALID_IMAGE (empty, corrupt, truncated)
    await expect(
      store.saveImage({ data: new Uint8Array(0), mediaType: "image/png" }),
    ).rejects.toMatchObject({ code: "INVALID_IMAGE" });
    await expect(
      store.saveImage({ data: Uint8Array.of(1, 2, 3, 4), mediaType: "image/png" }),
    ).rejects.toMatchObject({ code: "INVALID_IMAGE" });
    await expect(
      store.saveImage({
        data: validPng.subarray(0, Math.floor(validPng.length / 2)),
        mediaType: "image/png",
      }),
    ).rejects.toMatchObject({ code: "INVALID_IMAGE" });

    // IMAGE_TYPE_MISMATCH
    await expect(
      store.saveImage({ data: validPng, mediaType: "image/jpeg" }),
    ).rejects.toMatchObject({ code: "IMAGE_TYPE_MISMATCH" });

    // IMAGE_TOO_MANY_PIXELS (11*10 = 110 > 100)
    await expect(
      store.saveImage({ data: makePng(11, 10), mediaType: "image/png" }),
    ).rejects.toMatchObject({ code: "IMAGE_TOO_MANY_PIXELS" });

    // IMAGE_DIMENSION_TOO_LARGE (13 > 12, pixels = 13 <= 100)
    await expect(
      store.saveImage({ data: makePng(13, 1), mediaType: "image/png" }),
    ).rejects.toMatchObject({ code: "IMAGE_DIMENSION_TOO_LARGE" });

    // IMAGE_TOO_LARGE (exceeds 2048 bytes)
    await expect(
      store.saveImage({ data: new Uint8Array(2049), mediaType: "image/png" }),
    ).rejects.toMatchObject({ code: "IMAGE_TOO_LARGE" });

    // TOO_MANY_IMAGES
    await expect(
      store.saveImages([
        { data: validPng, mediaType: "image/png" },
        { data: validPng, mediaType: "image/png" },
        { data: validPng, mediaType: "image/png" },
      ]),
    ).rejects.toMatchObject({ code: "TOO_MANY_IMAGES" });

    // ATTACHMENT_NOT_FOUND
    const missingRef: ImageAttachmentRef = {
      attachmentId: brandString<AttachmentId>(`sha256:${"b".repeat(64)}`),
      mediaType: "image/png",
      bytes: 10,
      width: 1,
      height: 1,
    };
    await expect(store.readImage(missingRef)).rejects.toMatchObject({
      code: "ATTACHMENT_NOT_FOUND",
    });

    // ATTACHMENT_CORRUPT (tampered object bytes on disk)
    const saved = await store.saveImage({ data: validPng, mediaType: "image/png" });
    const objPath = store.imageHostPath(saved);
    await chmod(objPath, 0o600);
    await writeFile(objPath, Uint8Array.of(9, 9, 9));
    await expect(store.readImage(saved)).rejects.toMatchObject({ code: "ATTACHMENT_CORRUPT" });
  });

  it("handles readImageRequest pass-through, caching, shrink loop, impossible limit, and concurrent dedup", async () => {
    if (!NATIVE_AVAILABLE) return;

    const dshHome = await makeHome();
    const store = new RustAttachmentStore(new Context(), { dshHome });

    // 1. Pass-through when already within target dimensions and imageTargetBytes
    const smallRef = await store.saveImage({ data: makePng(8, 4), mediaType: "image/png" });
    const smallStored = await store.readImage(smallRef);
    const passthrough = await store.readImageRequest(smallRef, {
      width: 8,
      height: 8,
      maxImageBytes: 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    });
    expect(passthrough.data).toEqual(smallStored.data);
    expect(passthrough.mediaType).toBe("image/png");

    // 2. Resize + disk cache write + cache hit + corrupt cache auto-regeneration
    const bigRef = await store.saveImage({ data: makePng(64, 32), mediaType: "image/png" });
    const target = { width: 22, height: 11, maxImageBytes: 4096, imageTargetBytes: 4096 };
    const resized = await store.readImageRequest(bigRef, target);
    expect(resized).toMatchObject({
      width: 22,
      height: 11,
      mediaType: "image/jpeg",
      depth: "uchar",
      space: "srgb",
      hasAlpha: false,
    });
    const hash = String(resized.variantId).slice("sha256:".length);
    const cachedFile = join(
      dshHome,
      "cache",
      "attachments",
      "request-images",
      hash.slice(0, 2),
      hash,
    );
    await expect(readFile(cachedFile)).resolves.toEqual(Buffer.from(resized.data));
    if (process.platform !== "win32") {
      const st = await stat(cachedFile);
      expect(st.mode & 0o777).toBe(0o600);
    }

    // Cache hit returns identical bytes
    await expect(store.readImageRequest(bigRef, target)).resolves.toEqual(resized);

    // Corrupt cache entry is silently regenerated
    await writeFile(cachedFile, Uint8Array.of(1, 2, 3));
    const regenerated = await store.readImageRequest(bigRef, target);
    expect(regenerated.data).toEqual(resized.data);

    // 3. Shrink loop for noisy opaque & alpha PNGs
    for (const alpha of [false, true]) {
      const noisy = makePng(256, 128, { noisy: true, alpha });
      const noisyRef = await store.saveImage({ data: noisy, mediaType: "image/png" });
      const shrunk = await store.readImageRequest(noisyRef, {
        width: 256,
        height: 128,
        maxImageBytes: 2048,
        imageTargetBytes: 2048,
      });
      expect(shrunk.bytes).toBeLessThanOrEqual(2048);
      expect(shrunk.width).toBeLessThan(256);
      expect(shrunk.height).toBeLessThan(128);
      expect(shrunk.mediaType).toBe(alpha ? "image/webp" : "image/jpeg");
    }

    // 4. Impossible hard byte limit -> IMAGE_REQUEST_TOO_LARGE
    await expect(
      store.readImageRequest(bigRef, {
        width: 64,
        height: 32,
        maxImageBytes: 1,
        imageTargetBytes: 1,
      }),
    ).rejects.toMatchObject({ code: "IMAGE_REQUEST_TOO_LARGE" });

    // 5. Concurrent deduplication shares one CompressionLimiter run and isolates cancellation
    const dedupTarget = {
      width: 32,
      height: 16,
      maxImageBytes: 1024 * 1024,
      imageTargetBytes: 1024 * 1024,
    };
    const runSpy = vi.spyOn(CompressionLimiter.prototype, "run");
    const ac = new AbortController();
    const cancelReason = new Error("cancel one waiter");
    const p1 = store.readImageRequest(bigRef, dedupTarget, ac.signal);
    const p2 = store.readImageRequest(bigRef, dedupTarget);
    ac.abort(cancelReason);
    await expect(p1).rejects.toBe(cancelReason);
    await expect(p2).resolves.toMatchObject({ width: 32, height: 16 });
    expect(runSpy).toHaveBeenCalledTimes(1);
    runSpy.mockRestore();
  });
});
