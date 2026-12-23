/**
 * Drop-in Rust N-API replacement for `@deepseek-ai/dsh-attachment-local`
 * (`dsh-rust-optimize/attachment-image`) that eliminates `sharp` and
 * `libvips-cpp.so` from Node.js memory while preserving 100% parity with
 * upstream config, error codes, on-disk layout, permissions, `request-image-v7`
 * cache identity, encoding ladder, and verbatim file attachment streaming.
 *
 * When the native addon is unavailable or disabled via
 * `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1`, image codec operations lazily fall back
 * to `@deepseek-ai/dsh-attachment-local` via dynamic `import()` so `sharp` is
 * never loaded in native mode.
 *
 * @module dsh-rust-optimize/attachment-image
 */

import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import {
  AttachmentError,
  AttachmentStore,
} from "@deepseek-ai/dsh-attachment";
import type {
  FileAttachmentRef,
  ImageAttachmentLimits,
  ImageAttachmentRef,
  ImageMediaType,
  ImageRequestTarget,
  RequestImageAttachment,
  SaveFileAttachment,
  SaveFileStreamAttachment,
  SaveImageAttachment,
  StoredImageAttachment,
} from "@deepseek-ai/dsh-attachment";
import type { AttachmentId, ImageVariantId } from "@deepseek-ai/dsh-attachment/types";
import { brandString } from "@deepseek-ai/dsh-brand";
import { dshCachePath, resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import z from "@deepseek-ai/schemastery";
import {
  isNativeLoaded,
  nativeDetectImageAsync,
  nativeEncodeRequestImageAsync,
  nativeNormalizeImageAsync,
  nativeProbeImageAsync,
  type NativeEncodedImage,
  type NativeImageMeta,
} from "./native.ts";

/** Default maximum encoded bytes for one submitted image; oversized sources are refused, not shrunk. */
export const DEFAULT_MAX_IMAGE_BYTES = 50 * 1024 * 1024;
/** Default maximum images in one prompt. */
export const DEFAULT_MAX_IMAGES_PER_MESSAGE = 20;
/** Default maximum aggregate image bytes in one prompt. */
export const DEFAULT_MAX_MESSAGE_IMAGE_BYTES = 200 * 1024 * 1024;
/** Default maximum intrinsic pixels for one submitted image. */
export const DEFAULT_MAX_IMAGE_PIXELS = 64_000_000;
/** Default per-side pixel cap for one submitted image. */
export const DEFAULT_MAX_IMAGE_DIMENSION = 65_535;
/** Default total-pixel budget of the stored normalized image. */
export const DEFAULT_NORMALIZED_IMAGE_MAX_PIXELS = 2048 * 2048;
/** Default long-edge cap of the stored normalized image, applied after the total-pixel budget. */
export const DEFAULT_NORMALIZED_IMAGE_MAX_DIMENSION = 8192;
/** Default encoded-byte target for one stored normalized image. */
export const DEFAULT_NORMALIZED_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
/** Conservative default number of simultaneous native image transformations per store. */
export const DEFAULT_IMAGE_COMPRESSION_CONCURRENCY = 2;
/** Maximum configurable native image transformations per store. */
export const MAX_IMAGE_COMPRESSION_CONCURRENCY = 8;

const DEFAULT_REQUEST_IMAGE_MIN_SHRINK_FACTOR = 1.1;
const DEFAULT_REQUEST_IMAGE_BYTE_HEADROOM = 0.95;

/** Shared ladder for both encoders: spaced so each step buys a real size reduction. */
export const IMAGE_ENCODING_QUALITIES = [85, 75, 60] as const;
/** Fixed lossy-WebP effort matching upstream `@deepseek-ai/dsh-attachment-local`. */
export const WEBP_ENCODING_EFFORT = 0;
/** Transform version included in every cache and upload-index identity. */
export const REQUEST_IMAGE_TRANSFORM_VERSION = "request-image-v7";

const ID_PATTERN = /^sha256:([a-f0-9]{64})$/;
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
const SUPPORTED_MEDIA_TYPES: ReadonlySet<string> = new Set<ImageMediaType>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const durableHomes = new Set<string>();

/** Local attachment backend configuration (1:1 parity with `@deepseek-ai/dsh-attachment-local`). */
export interface Config {
  /** Explicit harness home; omitted follows `DSH_HOME`, then `~/.dsh`. */
  dshHome?: string;
  /** Maximum encoded bytes accepted for one submitted image. Default: 50 MiB. */
  maxImageBytes?: number;
  /** Maximum image count accepted in one submitted message. Default: 20. */
  maxImagesPerMessage?: number;
  /** Maximum aggregate encoded image bytes accepted in one submitted message. Default: 200 MiB. */
  maxMessageImageBytes?: number;
  /** Maximum intrinsic width multiplied by height accepted for one submitted image. Default: 64,000,000. */
  maxImagePixels?: number;
  /** Maximum intrinsic width and maximum intrinsic height accepted for one submitted image. Default: 65,535px. */
  maxImageDimension?: number;
  /** Total-pixel budget of the stored provider-independent normalized image. */
  normalizedImageMaxPixels?: number;
  /** Long-edge pixel cap of the stored provider-independent normalized image, applied after the total-pixel budget. */
  normalizedImageMaxDimension?: number;
  /**
   * Encoded-byte target of the stored provider-independent normalized image;
   * the smallest quality-ladder output is kept when no quality fits.
   */
  normalizedImageMaxBytes?: number;
  /** Maximum simultaneous normalization or request-image transformations in this service instance. */
  imageCompressionConcurrency?: number;
  /** Minimum long-edge shrink divisor after a request image exceeds its hard byte limit; must be greater than one. Default: 1.1. */
  requestImageMinShrinkFactor?: number;
  /** Fraction of the hard byte limit used to estimate the next request-image size; in (0, 1]. Default: 0.95. */
  requestImageByteHeadroom?: number;
}

/** Decoded metadata from a supported image. */
export interface DetectedImage {
  mediaType: ImageMediaType;
  /** Intrinsic width with EXIF orientation applied — the width a viewer perceives. */
  width: number;
  /** Intrinsic height with EXIF orientation applied — the height a viewer perceives. */
  height: number;
  /** Whether the container carries more than one frame. */
  animated: boolean;
  /** Whether the bytes carry descriptive metadata, a color profile, or orientation. */
  carriesMetadata: boolean;
  /** Sample depth reported for the decoded channels (`uchar`, `ushort`, etc.). */
  depth: string;
  /** Color space reported for the decoded pixels (`srgb`, `rgb16`, `cmyk`, etc.). */
  space: string;
  /** Whether decoded pixels carry an alpha channel. */
  hasAlpha: boolean;
}

/** Admission limits applied to a decoded raster's intrinsic dimensions. */
export interface DecodedImageLimits {
  /** Decoded-pixel (width times height) admission limit. */
  maxPixels?: number;
  /** Per-side admission limit applied to width and height independently. */
  maxDimension?: number;
}

/** Deployment-resolved policy for the persisted normalized attachment. */
export interface NormalizationPolicy {
  /** Total-pixel budget; larger sources are downscaled proportionally. */
  maxPixels: number;
  /** Long-edge cap in pixels applied after the total-pixel budget, bounding extreme aspect ratios. */
  maxDimension: number;
  /** Encoded-byte target for the quality ladder; the smallest ladder output is kept when no quality fits. */
  maxBytes: number;
}

/** Normalized bytes beside the facts recorded by a durable reference. */
export interface NormalizedImage {
  data: Uint8Array;
  mediaType: ImageMediaType;
  width: number;
  height: number;
}

/** Fully prepared normalized object, verified before any batch member is persisted. */
export interface PreparedImageFile {
  /** Deterministic normalized bytes whose digest is {@link ref.attachmentId}. */
  data: Uint8Array;
  /** Durable reference describing {@link data}. */
  ref: ImageAttachmentRef;
}

/** Resolved encoder controls for deterministic byte-limit enforcement. */
export interface RequestImageResizePolicy {
  /** Minimum divisor of the long edge after an oversized encoding; greater than one. */
  minShrinkFactor: number;
  /** Fraction of the hard byte limit used to estimate the next size; greater than zero and at most one. */
  byteHeadroom: number;
}

/** Digest and byte count produced while streaming one immutable object to disk. */
export interface StreamedImmutableObject {
  readonly sha256: string;
  readonly bytes: number;
}

interface EncodedRequestImage {
  data: Uint8Array;
  mediaType: ImageMediaType;
  width: number;
  height: number;
}

interface VerifiedRequestImage extends EncodedRequestImage {
  hasAlpha: boolean;
}

interface UpstreamAttachmentLocalModule {
  validateImageFile(
    input: SaveImageAttachment,
    limits: ImageAttachmentLimits,
    policy: NormalizationPolicy,
  ): Promise<void>;
  prepareImageFile(
    input: SaveImageAttachment,
    limits: ImageAttachmentLimits,
    policy: NormalizationPolicy,
  ): Promise<PreparedImageFile>;
  readImageFile(
    root: string,
    ref: ImageAttachmentRef,
    signal?: AbortSignal,
  ): Promise<StoredImageAttachment>;
  readRequestImageFile(
    root: string,
    attachment: StoredImageAttachment,
    target: ImageRequestTarget,
    policy: RequestImageResizePolicy,
    signal?: AbortSignal,
  ): Promise<RequestImageAttachment>;
}

const UPSTREAM_FALLBACK_SPECIFIER = "@deepseek-ai/dsh-attachment-local";
let cachedUpstreamFallback: Promise<UpstreamAttachmentLocalModule> | undefined;

function loadUpstreamFallback(
  failureCode: "ATTACHMENT_WRITE_FAILED" | "ATTACHMENT_READ_FAILED",
): Promise<UpstreamAttachmentLocalModule> {
  if (cachedUpstreamFallback === undefined) {
    cachedUpstreamFallback = (
      import(UPSTREAM_FALLBACK_SPECIFIER) as Promise<UpstreamAttachmentLocalModule>
    ).catch((cause: unknown) => {
      cachedUpstreamFallback = undefined;
      throw new AttachmentError(
        "Native image addon is unavailable and @deepseek-ai/dsh-attachment-local fallback could not be loaded.",
        failureCode,
        { cause },
      );
    });
  }
  return cachedUpstreamFallback;
}

function toBuffer(data: Uint8Array): Buffer {
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function isSupportedMediaType(value: string): value is ImageMediaType {
  return SUPPORTED_MEDIA_TYPES.has(value);
}

function toDetectedImage(meta: NativeImageMeta): DetectedImage {
  if (!isSupportedMediaType(meta.mediaType)) {
    throw new AttachmentError("Unsupported or malformed image data.", "INVALID_IMAGE");
  }
  return {
    mediaType: meta.mediaType,
    width: meta.width,
    height: meta.height,
    animated: meta.animated,
    carriesMetadata: meta.carriesMetadata,
    depth: meta.depth,
    space: meta.space,
    hasAlpha: meta.hasAlpha,
  };
}

function toEncodedImage(encoded: NativeEncodedImage): EncodedRequestImage {
  if (encoded.mediaType !== "image/webp" && encoded.mediaType !== "image/jpeg") {
    throw new AttachmentError(
      "Native image encoder returned an unsupported media type.",
      "ATTACHMENT_WRITE_FAILED",
    );
  }
  return {
    data: new Uint8Array(encoded.data.buffer, encoded.data.byteOffset, encoded.data.byteLength),
    mediaType: encoded.mediaType,
    width: encoded.width,
    height: encoded.height,
  };
}

function mapNativeImageError(error: unknown): AttachmentError {
  if (error instanceof AttachmentError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("IMAGE_TOO_MANY_PIXELS:")) {
    return new AttachmentError(
      "Image exceeds the configured decoded-pixel limit.",
      "IMAGE_TOO_MANY_PIXELS",
    );
  }
  if (message.startsWith("IMAGE_DIMENSION_TOO_LARGE:")) {
    return new AttachmentError(
      "Image exceeds the configured per-side pixel limit.",
      "IMAGE_DIMENSION_TOO_LARGE",
    );
  }
  if (message.startsWith("IMAGE_REQUEST_TOO_LARGE:")) {
    const detail = message.slice("IMAGE_REQUEST_TOO_LARGE:".length).trim();
    return new AttachmentError(
      detail.length > 0 ? detail : "Image exceeds the configured request byte limit.",
      "IMAGE_REQUEST_TOO_LARGE",
    );
  }
  return new AttachmentError("Unsupported or malformed image data.", "INVALID_IMAGE", {
    cause: error,
  });
}

/**
 * Check alpha metadata for bytes produced by this package's encoders.
 * WebP encoders may omit an all-opaque alpha plane from WebP output; every
 * other addition or removal indicates incompatible output metadata.
 * @param sourceHasAlpha - whether the source bytes declare an alpha plane, or undefined when unspecified.
 * @param output - decoded media type and alpha metadata from the encoded result.
 * @returns whether the output alpha metadata is compatible with the source.
 */
export function encodedAlphaIsCompatible(
  sourceHasAlpha: boolean | undefined,
  output: Pick<DetectedImage, "mediaType" | "hasAlpha">,
): boolean {
  return (
    sourceHasAlpha === undefined ||
    output.hasAlpha === sourceHasAlpha ||
    (sourceHasAlpha && !output.hasAlpha && output.mediaType === "image/webp")
  );
}

/**
 * Parse a supported raster's header in Rust without decoding pixels.
 * @param data - complete encoded image bytes.
 * @returns verified format and intrinsic dimensions.
 */
export async function probeImage(data: Uint8Array): Promise<DetectedImage> {
  if (data.byteLength === 0) {
    throw new AttachmentError("Image is empty.", "INVALID_IMAGE");
  }
  try {
    const meta = await nativeProbeImageAsync(toBuffer(data));
    if (meta === undefined) {
      throw new AttachmentError(
        "Native image addon is unavailable for probeImage.",
        "ATTACHMENT_READ_FAILED",
      );
    }
    return toDetectedImage(meta);
  } catch (error) {
    throw mapNativeImageError(error);
  }
}

/**
 * Fully decode a supported raster in Rust and return its intrinsic metadata.
 * @param data - complete encoded image bytes.
 * @param limits - intrinsic-dimension admission limits.
 * @returns verified format and dimensions.
 */
export async function detectImage(
  data: Uint8Array,
  limits?: DecodedImageLimits,
): Promise<DetectedImage> {
  if (data.byteLength === 0) {
    throw new AttachmentError("Image is empty.", "INVALID_IMAGE");
  }
  try {
    const meta = await nativeDetectImageAsync(
      toBuffer(data),
      limits?.maxPixels,
      limits?.maxDimension,
    );
    if (meta === undefined) {
      throw new AttachmentError(
        "Native image addon is unavailable for detectImage.",
        "ATTACHMENT_WRITE_FAILED",
      );
    }
    return toDetectedImage(meta);
  } catch (error) {
    throw mapNativeImageError(error);
  }
}

/**
 * Whether bytes already satisfy the normalization requirements.
 * @param detected - fully decoded source facts.
 * @param bytes - encoded source length.
 * @param policy - resolved normalization limits.
 * @returns whether the source can pass through byte-identically.
 */
export function canPassThroughNormalization(
  detected: DetectedImage,
  bytes: number,
  policy: NormalizationPolicy,
): boolean {
  return (
    detected.mediaType !== "image/gif" &&
    !detected.animated &&
    !detected.carriesMetadata &&
    detected.depth === "uchar" &&
    detected.space === "srgb" &&
    bytes <= policy.maxBytes &&
    detected.width * detected.height <= policy.maxPixels &&
    Math.max(detected.width, detected.height) <= policy.maxDimension
  );
}

async function verifyNormalizedImage(
  image: NormalizedImage,
  expectedAlpha: boolean | undefined,
): Promise<NormalizedImage> {
  const detected = await detectImage(image.data);
  if (
    detected.mediaType !== image.mediaType ||
    detected.width !== image.width ||
    detected.height !== image.height ||
    detected.animated ||
    detected.carriesMetadata ||
    detected.depth !== "uchar" ||
    detected.space !== "srgb" ||
    !encodedAlphaIsCompatible(expectedAlpha, detected)
  ) {
    throw new AttachmentError(
      "Image normalization did not produce a single-frame 8-bit sRGB image with matching metadata.",
      "ATTACHMENT_WRITE_FAILED",
    );
  }
  return image;
}

/**
 * Produce the persisted provider-independent normalized version of one fully decoded source.
 * @param data - complete admitted source bytes.
 * @param detected - fully decoded source facts.
 * @param policy - resolved independent normalization limits.
 * @returns verified provider-independent normalized bytes and metadata.
 */
export async function normalizeImage(
  data: Uint8Array,
  detected: DetectedImage,
  policy: NormalizationPolicy,
): Promise<NormalizedImage> {
  if (canPassThroughNormalization(detected, data.byteLength, policy)) {
    return {
      data,
      mediaType: detected.mediaType,
      width: detected.width,
      height: detected.height,
    };
  }
  try {
    const encoded = await nativeNormalizeImageAsync(
      toBuffer(data),
      policy.maxPixels,
      policy.maxDimension,
      policy.maxBytes,
      IMAGE_ENCODING_QUALITIES,
    );
    if (encoded === undefined) {
      throw new Error("Native image addon is unavailable for normalization.");
    }
    const chosen = toEncodedImage(encoded);
    return await verifyNormalizedImage(
      chosen,
      detected.mediaType === "image/gif" ? undefined : detected.hasAlpha,
    );
  } catch (error) {
    if (error instanceof AttachmentError) throw error;
    const source =
      detected.mediaType === "image/png" && detected.depth !== "uchar"
        ? `${detected.depth === "ushort" ? "16-bit" : detected.depth} PNG`
        : `${detected.depth} ${detected.mediaType.slice("image/".length).toUpperCase()}`;
    throw new AttachmentError(
      `The ${source} could not be converted to the normalized 8-bit sRGB form.`,
      "ATTACHMENT_WRITE_FAILED",
      { cause: error },
    );
  }
}

/**
 * Preserve Error rejections and normalize non-Error native binding values.
 * @param reason - rejection reason returned by a compression task.
 * @returns an Error suitable for promise rejection.
 */
export function compressionFailure(reason: unknown): Error {
  return reason instanceof Error
    ? reason
    : new Error("Image compression task rejected with a non-Error value.", { cause: reason });
}

/** FIFO limiter for asynchronous compression work. */
export class CompressionLimiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(readonly concurrency: number) {}

  run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const start = (): void => {
        this.active += 1;
        const release = (): void => {
          this.active -= 1;
          this.waiting.shift()?.();
        };
        void Promise.resolve()
          .then(task)
          .then(
            (value) => {
              release();
              resolvePromise(value);
            },
            (error: unknown) => {
              release();
              rejectPromise(compressionFailure(error));
            },
          );
      };
      if (this.active < this.concurrency) start();
      else this.waiting.push(start);
    });
  }
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new Error("Attachment request cancelled with a non-Error reason.", { cause: reason });
}

class SharedRequest<T> {
  readonly controller = new AbortController();
  readonly promise: Promise<T>;
  private settled = false;
  private waiters = 0;

  constructor(start: (signal: AbortSignal) => Promise<T>) {
    this.promise = start(this.controller.signal).finally(() => {
      this.settled = true;
    });
  }

  wait(signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    this.waiters += 1;
    if (signal === undefined) {
      return this.promise.finally(() => {
        this.release(false);
      });
    }
    let released = false;
    const release = (cancelled: boolean): void => {
      if (released) return;
      released = true;
      this.release(cancelled, signal);
    };
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const abort = (): void => {
        release(true);
        rejectPromise(abortReason(signal));
      };
      signal.addEventListener("abort", abort, { once: true });
      void this.promise.then(
        (value) => {
          signal.removeEventListener("abort", abort);
          release(false);
          resolvePromise(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", abort);
          release(false);
          rejectPromise(compressionFailure(error));
        },
      );
    });
  }

  private release(cancelled: boolean, signal?: AbortSignal): void {
    this.waiters -= 1;
    if (cancelled && this.waiters === 0 && !this.settled && signal !== undefined) {
      this.controller.abort(abortReason(signal));
    }
  }
}

function digestBytes(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function displayName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const leaf = value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);
  const clean = leaf.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
  return clean === "" ? undefined : clean;
}

function ensureReference(ref: ImageAttachmentRef): string {
  const match = ID_PATTERN.exec(String(ref.attachmentId));
  if (match?.[1] === undefined) {
    throw new AttachmentError("Attachment reference is invalid.", "INVALID_ATTACHMENT_REF");
  }
  return match[1];
}

/**
 * Derive the absolute immutable-object path for one normalized attachment.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param ref - durable normalized attachment reference.
 * @returns provider-local path without reading the object.
 */
export function normalizedImagePath(root: string, ref: ImageAttachmentRef): string {
  const sha256 = ensureReference(ref);
  return join(root, "objects", sha256.slice(0, 2), sha256);
}

async function inspectMetadata(
  data: Uint8Array,
  declaredMediaType: ImageAttachmentRef["mediaType"],
  limits: ImageAttachmentLimits,
): Promise<DetectedImage> {
  if (data.byteLength === 0) throw new AttachmentError("Image is empty.", "INVALID_IMAGE");
  const detected = await detectImage(data, {
    maxPixels: limits.maxImagePixels,
    maxDimension: limits.maxImageDimension,
  });
  if (detected.mediaType !== declaredMediaType) {
    throw new AttachmentError(
      "Declared image type does not match its bytes.",
      "IMAGE_TYPE_MISMATCH",
    );
  }
  return detected;
}

/**
 * Run the full admission policy for one image without touching storage, including normalization.
 * @param input - encoded bytes and declared metadata.
 * @param limits - resolved source admission policy.
 * @param policy - resolved normalization policy.
 */
export async function validateImageFile(
  input: SaveImageAttachment,
  limits: ImageAttachmentLimits,
  policy: NormalizationPolicy,
): Promise<void> {
  await prepareImageFile(input, limits, policy);
}

/**
 * Decode, normalize, and verify one submitted image without touching storage.
 * @param input - submitted encoded bytes and declared media type.
 * @param limits - source admission policy.
 * @param policy - independent normalization policy.
 * @returns immutable reference facts beside bytes ready for atomic publication.
 */
export async function prepareImageFile(
  input: SaveImageAttachment,
  limits: ImageAttachmentLimits,
  policy: NormalizationPolicy,
): Promise<PreparedImageFile> {
  if (input.data.byteLength > limits.maxImageBytes) {
    throw new AttachmentError("Image exceeds the configured byte limit.", "IMAGE_TOO_LARGE");
  }
  const detected = await inspectMetadata(input.data, input.mediaType, limits);
  const normalized = await normalizeImage(input.data, detected, policy);
  const sha256 = digestBytes(normalized.data);
  const name = displayName(input.name);
  const downscaled =
    detected.width !== normalized.width || detected.height !== normalized.height;
  return {
    data: normalized.data,
    ref: {
      attachmentId: brandString<AttachmentId>(`sha256:${sha256}`),
      mediaType: normalized.mediaType,
      width: normalized.width,
      height: normalized.height,
      bytes: normalized.data.byteLength,
      ...(name !== undefined ? { name } : {}),
      ...(downscaled
        ? { originalDimensions: { width: detected.width, height: detected.height } }
        : {}),
    },
  };
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureDurableDirectory(path: string, boundary: string): Promise<void> {
  const target = resolve(path);
  const stop = resolve(boundary);
  await mkdir(target, { recursive: true, mode: 0o700 });
  await chmod(target, 0o700);
  let level = target;
  while (level !== stop) {
    const parent = dirname(level);
    await syncDirectory(parent);
    if (parent === level) return;
    level = parent;
  }
}

async function ensureDurableHome(path: string): Promise<string> {
  const home = resolve(path);
  if (!durableHomes.has(home)) {
    await ensureDurableDirectory(home, parse(home).root);
    durableHomes.add(home);
  }
  return home;
}

async function digestFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function removeTemporary(path: string): Promise<void> {
  await unlink(path).catch((cleanupError: unknown) => {
    if (!(cleanupError instanceof Error && "code" in cleanupError && cleanupError.code === "ENOENT")) {
      throw cleanupError;
    }
  });
}

interface StagedImmutableObject extends StreamedImmutableObject {
  readonly path: string;
  readonly boundary: string;
}

async function stageImmutableObject(
  root: string,
  data: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<StagedImmutableObject> {
  const staging = join(root, "tmp");
  const boundary = await ensureDurableHome(dirname(dirname(resolve(root))));
  await ensureDurableDirectory(staging, boundary);
  const temporary = join(staging, randomUUID());
  let handle;
  try {
    handle = await open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of data) {
      signal?.throwIfAborted();
      await handle.writeFile(chunk);
      hash.update(chunk);
      bytes += chunk.byteLength;
    }
    signal?.throwIfAborted();
    await handle.sync();
    signal?.throwIfAborted();
    await handle.close();
    handle = undefined;
    return { path: temporary, boundary, sha256: hash.digest("hex"), bytes };
  } catch (error) {
    if (handle !== undefined) {
      await handle.close().catch(() => {});
    }
    await removeTemporary(temporary);
    if (error instanceof AttachmentError || signal?.aborted === true) throw error;
    throw new AttachmentError("Unable to persist attachment.", "ATTACHMENT_WRITE_FAILED", {
      cause: error,
    });
  }
}

async function publishStagedObject(
  root: string,
  target: string,
  staged: StagedImmutableObject,
): Promise<void> {
  const parent = dirname(target);
  try {
    await ensureDurableDirectory(parent, staged.boundary);
    try {
      await link(staged.path, target);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if ((await digestFile(target)) !== staged.sha256) {
        throw new AttachmentError(
          "Stored attachment failed integrity verification.",
          "ATTACHMENT_CORRUPT",
        );
      }
    }
    await unlink(staged.path);
    await chmod(target, 0o400);
    const stop = resolve(root);
    for (let level = parent; level !== stop; level = dirname(level)) {
      await syncDirectory(level);
      if (dirname(level) === level) break;
    }
  } catch (error) {
    await removeTemporary(staged.path);
    if (error instanceof AttachmentError) throw error;
    throw new AttachmentError("Unable to persist attachment.", "ATTACHMENT_WRITE_FAILED", {
      cause: error,
    });
  }
}

/**
 * Publish one immutable content-addressed object below a versioned attachment root.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param target - absolute final object path below `root`.
 * @param data - exact object bytes whose digest is `sha256`.
 * @param sha256 - hex digest the stored bytes must match on deduplication.
 */
export async function publishImmutableObject(
  root: string,
  target: string,
  data: Uint8Array,
  sha256: string,
): Promise<void> {
  const staged = await stageImmutableObject(
    root,
    (function* (): Iterable<Uint8Array> {
      yield data;
    })(),
  );
  if (staged.sha256 !== sha256) {
    await removeTemporary(staged.path);
    throw new AttachmentError(
      "Attachment bytes do not match their publication digest.",
      "ATTACHMENT_CORRUPT",
    );
  }
  await publishStagedObject(root, target, staged);
}

/**
 * Stream one immutable object from bounded chunks into a staging file, then publish it.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param data - exact object bytes in order.
 * @param targetFor - derive the final absolute target from the completed digest and byte count.
 * @param signal - optional cancellation for source reads and storage writes.
 * @returns digest and exact byte count of the published object.
 */
export async function publishImmutableObjectStream(
  root: string,
  data: AsyncIterable<Uint8Array>,
  targetFor: (sha256: string, bytes: number) => string,
  signal?: AbortSignal,
): Promise<StreamedImmutableObject> {
  const staged = await stageImmutableObject(root, data, signal);
  let target: string;
  try {
    target = targetFor(staged.sha256, staged.bytes);
  } catch (error) {
    await removeTemporary(staged.path);
    throw error;
  }
  await publishStagedObject(root, target, staged);
  return { sha256: staged.sha256, bytes: staged.bytes };
}

/**
 * Publish another durable hard-link name for an existing immutable object.
 * @param root - absolute versioned attachment root.
 * @param source - existing content-addressed object below `root`.
 * @param target - new alias below `root`.
 * @param sha256 - expected object digest for an existing-target race.
 */
export async function publishImmutableAlias(
  root: string,
  source: string,
  target: string,
  sha256: string,
): Promise<void> {
  const parent = dirname(target);
  try {
    const boundary = await ensureDurableHome(dirname(dirname(resolve(root))));
    await ensureDurableDirectory(parent, boundary);
    try {
      await link(source, target);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if ((await digestFile(target)) !== sha256) {
        throw new AttachmentError(
          "Stored attachment failed integrity verification.",
          "ATTACHMENT_CORRUPT",
        );
      }
    }
    await chmod(target, 0o400);
    const stop = resolve(root);
    for (let level = parent; level !== stop; level = dirname(level)) {
      await syncDirectory(level);
      if (dirname(level) === level) break;
    }
  } catch (error) {
    if (error instanceof AttachmentError) throw error;
    throw new AttachmentError("Unable to persist attachment.", "ATTACHMENT_WRITE_FAILED", {
      cause: error,
    });
  }
}

/**
 * Publish one already verified normalized image below a versioned attachment root.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param prepared - deterministic normalized bytes and reference.
 * @returns durable content-addressed normalized image reference.
 */
export async function commitPreparedImageFile(
  root: string,
  prepared: PreparedImageFile,
): Promise<ImageAttachmentRef> {
  const normalized = prepared.data;
  const sha256 = ensureReference(prepared.ref);
  if (digestBytes(normalized) !== sha256 || normalized.byteLength !== prepared.ref.bytes) {
    throw new AttachmentError(
      "Prepared attachment bytes do not match their reference.",
      "ATTACHMENT_CORRUPT",
    );
  }
  await publishImmutableObject(root, normalizedImagePath(root, prepared.ref), normalized, sha256);
  return prepared.ref;
}

/**
 * Decode and normalize one image once, then publish the prepared object.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param input - submitted encoded bytes and declared media type.
 * @param limits - resolved source admission policy.
 * @param policy - resolved normalization policy.
 * @returns durable content-addressed normalized image reference.
 */
export async function saveImageFile(
  root: string,
  input: SaveImageAttachment,
  limits: ImageAttachmentLimits,
  policy: NormalizationPolicy,
): Promise<ImageAttachmentRef> {
  return commitPreparedImageFile(root, await prepareImageFile(input, limits, policy));
}

/**
 * Read and verify one content-addressed image using the Rust header probe.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param ref - supplied image reference; display fields are returned unchanged.
 * @param signal - optional cancellation for filesystem and verification work.
 * @returns verified bytes and reference.
 */
export async function readImageFile(
  root: string,
  ref: ImageAttachmentRef,
  signal?: AbortSignal,
): Promise<StoredImageAttachment> {
  signal?.throwIfAborted();
  const sha256 = ensureReference(ref);
  let data: Uint8Array;
  try {
    data = new Uint8Array(await readFile(normalizedImagePath(root, ref), { signal }));
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new AttachmentError("Attachment object is missing.", "ATTACHMENT_NOT_FOUND");
    }
    throw new AttachmentError("Unable to read image attachment.", "ATTACHMENT_READ_FAILED", {
      cause: error,
    });
  }
  signal?.throwIfAborted();
  if (digestBytes(data) !== sha256) {
    throw new AttachmentError(
      "Stored attachment failed integrity verification.",
      "ATTACHMENT_CORRUPT",
    );
  }
  const metadata = await probeImage(data);
  signal?.throwIfAborted();
  if (
    metadata.mediaType !== ref.mediaType ||
    data.byteLength !== ref.bytes ||
    metadata.width !== ref.width ||
    metadata.height !== ref.height
  ) {
    throw new AttachmentError(
      "Stored attachment metadata does not match its reference.",
      "ATTACHMENT_CORRUPT",
    );
  }
  return { ref, data };
}

function isWindowsDeviceName(name: string): boolean {
  const dot = name.indexOf(".");
  const stem = (dot < 0 ? name : name.slice(0, dot)).replace(/[. ]+$/u, "");
  return WINDOWS_DEVICE_NAME.test(stem);
}

function utf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0;
  let prefix = "";
  for (const character of Buffer.from(value).toString("utf8")) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    prefix += character;
    bytes += characterBytes;
  }
  return prefix;
}

/**
 * Sanitize one caller display name into a safe stored leaf name across POSIX and Windows.
 * @param value - caller-declared display name, possibly a full client path.
 * @returns a non-empty leaf name safe to store on every supported filesystem.
 */
export function fileLeafName(value: string | undefined): string {
  if (value === undefined) return "file";
  const leaf = value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);
  let clean = leaf
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .trim()
    .replace(/[. ]+$/u, "");
  if (isWindowsDeviceName(clean)) clean = `_${clean}`;
  clean = utf8Prefix(clean, 255).replace(/[. ]+$/u, "");
  return clean === "" || clean === "." || clean === ".." ? "file" : clean;
}

function ensureFileReference(ref: FileAttachmentRef): string {
  const match = ID_PATTERN.exec(String(ref.attachmentId));
  if (match?.[1] === undefined || ref.name !== fileLeafName(ref.name)) {
    throw new AttachmentError("File attachment reference is invalid.", "INVALID_ATTACHMENT_REF");
  }
  return match[1];
}

/**
 * Derive the absolute immutable-object path for one stored file.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param ref - durable file reference from the session log or an upload receipt.
 * @returns provider-local path without reading the object.
 */
export function storedFilePath(root: string, ref: FileAttachmentRef): string {
  const sha256 = ensureFileReference(ref);
  return join(root, "files", sha256.slice(0, 2), sha256, ref.name);
}

function storedFileObjectPath(root: string, sha256: string): string {
  return join(root, "file-objects", sha256.slice(0, 2), sha256);
}

/**
 * Commit one file byte-for-byte below a versioned attachment root.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param input - exact bytes and optional display name.
 * @returns the durable content-addressed file reference.
 */
export async function saveFileVerbatim(
  root: string,
  input: SaveFileAttachment,
): Promise<FileAttachmentRef> {
  const sha256 = digestBytes(input.data);
  const ref: FileAttachmentRef = {
    attachmentId: brandString<AttachmentId>(`sha256:${sha256}`),
    name: fileLeafName(input.name),
    bytes: input.data.byteLength,
  };
  const objectPath = storedFileObjectPath(root, sha256);
  await publishImmutableObject(root, objectPath, input.data, sha256);
  await publishImmutableAlias(root, objectPath, storedFilePath(root, ref), sha256);
  return ref;
}

/**
 * Commit one file byte-for-byte from bounded chunks below a versioned attachment root.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param input - ordered exact bytes, optional cancellation, and display name.
 * @returns the durable content-addressed file reference.
 */
export async function saveFileStreamVerbatim(
  root: string,
  input: SaveFileStreamAttachment,
): Promise<FileAttachmentRef> {
  const name = fileLeafName(input.name);
  const stored = await publishImmutableObjectStream(
    root,
    input.data,
    (sha256) => storedFileObjectPath(root, sha256),
    input.signal,
  );
  const ref: FileAttachmentRef = {
    attachmentId: brandString<AttachmentId>(`sha256:${stored.sha256}`),
    name,
    bytes: stored.bytes,
  };
  input.signal?.throwIfAborted();
  await publishImmutableAlias(
    root,
    storedFileObjectPath(root, stored.sha256),
    storedFilePath(root, ref),
    stored.sha256,
  );
  input.signal?.throwIfAborted();
  return ref;
}

/**
 * Read one stored file in bounded chunks and verify its byte count and digest.
 * @param root - absolute `DSH_HOME/attachments/v1` root.
 * @param ref - durable file reference from the session log.
 * @param signal - optional cancellation for filesystem reads.
 * @returns exact stored bytes in order; integrity failures reject after the final chunk.
 */
export async function* readFileStreamVerbatim(
  root: string,
  ref: FileAttachmentRef,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  signal?.throwIfAborted();
  const sha256 = ensureFileReference(ref);
  const stream = createReadStream(storedFilePath(root, ref), {
    highWaterMark: 1 << 16,
    ...(signal === undefined ? {} : { signal }),
  });
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      const data = chunk as Buffer;
      hash.update(data);
      bytes += data.byteLength;
      yield data;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new AttachmentError("File attachment object is missing.", "ATTACHMENT_NOT_FOUND");
    }
    throw new AttachmentError("Unable to read file attachment.", "ATTACHMENT_READ_FAILED", {
      cause: error,
    });
  } finally {
    stream.destroy();
  }
  signal?.throwIfAborted();
  if (bytes !== ref.bytes || hash.digest("hex") !== sha256) {
    throw new AttachmentError(
      "Stored file attachment failed integrity verification.",
      "ATTACHMENT_CORRUPT",
    );
  }
}

function checkedInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AttachmentError(`${name} must be a positive integer.`, "INVALID_ATTACHMENT_REF");
  }
  return value;
}

function validateTarget(target: ImageRequestTarget): void {
  checkedInteger(target.width, "Image request width");
  checkedInteger(target.height, "Image request height");
  checkedInteger(target.maxImageBytes, "Image request maxImageBytes");
  checkedInteger(target.imageTargetBytes, "Image request imageTargetBytes");
  if (target.imageTargetBytes > target.maxImageBytes) {
    throw new AttachmentError(
      "Image request imageTargetBytes must not exceed maxImageBytes.",
      "INVALID_ATTACHMENT_REF",
    );
  }
}

function descriptor(
  attachment: ImageAttachmentRef,
  target: ImageRequestTarget,
  policy: RequestImageResizePolicy,
): string {
  return JSON.stringify({
    transformVersion: REQUEST_IMAGE_TRANSFORM_VERSION,
    attachmentId: attachment.attachmentId,
    targetWidth: target.width,
    targetHeight: target.height,
    maxImageBytes: target.maxImageBytes,
    imageTargetBytes: target.imageTargetBytes,
    resize: { minShrinkFactor: policy.minShrinkFactor, byteHeadroom: policy.byteHeadroom },
    encoding: {
      webpQualities: IMAGE_ENCODING_QUALITIES,
      webpEffort: WEBP_ENCODING_EFFORT,
      jpegQualities: IMAGE_ENCODING_QUALITIES,
      order: ["alpha:webp", "opaque:jpeg"],
      colourspace: "srgb",
    },
  });
}

/**
 * Complete deterministic identity for one attachment and route-chosen request target.
 * Matches `@deepseek-ai/dsh-attachment-local`'s `request-image-v7` hash verbatim.
 * @param attachment - provider-independent durable normalized attachment reference.
 * @param target - route-chosen dimensions, hard byte limit, and preferred byte target.
 * @param policy - resolved size-reduction controls.
 * @returns branded digest over every request transform input.
 */
export function requestImageVariantId(
  attachment: ImageAttachmentRef,
  target: ImageRequestTarget,
  policy: RequestImageResizePolicy,
): ImageVariantId {
  return brandString<ImageVariantId>(
    `sha256:${digestBytes(descriptor(attachment, target, policy))}`,
  );
}

function cachePath(root: string, hash: string): string {
  return join(root, "request-images", hash.slice(0, 2), hash);
}

async function readCached(
  path: string,
  target: ImageRequestTarget,
  expectedAlpha: boolean,
  signal?: AbortSignal,
): Promise<VerifiedRequestImage | undefined> {
  try {
    const data = new Uint8Array(await readFile(path, { signal }));
    if (data.byteLength > target.maxImageBytes) return undefined;
    const detected = await probeImage(data);
    if (
      detected.depth !== "uchar" ||
      detected.space !== "srgb" ||
      detected.width > target.width ||
      detected.height > target.height ||
      !encodedAlphaIsCompatible(expectedAlpha, detected)
    ) {
      return undefined;
    }
    return {
      data,
      mediaType: detected.mediaType,
      width: detected.width,
      height: detected.height,
      hasAlpha: detected.hasAlpha,
    };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
    signal?.throwIfAborted();
    return undefined;
  }
}

async function verifyRequestImage(
  image: EncodedRequestImage,
  expectedAlpha: boolean,
): Promise<VerifiedRequestImage> {
  const detected = await detectImage(image.data);
  if (
    detected.depth !== "uchar" ||
    detected.space !== "srgb" ||
    detected.width !== image.width ||
    detected.height !== image.height ||
    detected.mediaType !== image.mediaType ||
    !encodedAlphaIsCompatible(expectedAlpha, detected)
  ) {
    throw new AttachmentError(
      "Encoded model-request image does not match its verified 8-bit sRGB metadata.",
      "ATTACHMENT_WRITE_FAILED",
    );
  }
  return { ...image, hasAlpha: detected.hasAlpha };
}

async function writeCached(path: string, data: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function createRequestImage(
  attachment: StoredImageAttachment,
  target: ImageRequestTarget,
  policy: RequestImageResizePolicy,
  signal: AbortSignal | undefined,
): Promise<EncodedRequestImage> {
  if (
    target.width >= attachment.ref.width &&
    target.height >= attachment.ref.height &&
    attachment.data.byteLength <= target.imageTargetBytes
  ) {
    return {
      data: attachment.data,
      mediaType: attachment.ref.mediaType,
      width: attachment.ref.width,
      height: attachment.ref.height,
    };
  }
  signal?.throwIfAborted();
  const byWidth = attachment.ref.width >= attachment.ref.height;
  try {
    const encoded = await nativeEncodeRequestImageAsync(
      toBuffer(attachment.data),
      target.width,
      target.height,
      target.maxImageBytes,
      target.imageTargetBytes,
      policy.minShrinkFactor,
      policy.byteHeadroom,
      IMAGE_ENCODING_QUALITIES,
      byWidth,
    );
    signal?.throwIfAborted();
    if (encoded === undefined) {
      throw new AttachmentError(
        "Native image addon is unavailable for request-image encoding.",
        "ATTACHMENT_WRITE_FAILED",
      );
    }
    return toEncodedImage(encoded);
  } catch (error) {
    signal?.throwIfAborted();
    throw mapNativeImageError(error);
  }
}

/**
 * Generate or reuse one request image below the local attachment cache root.
 * @param root - absolute attachment cache root; variants use its `request-images` child.
 * @param attachment - verified normalized attachment bytes and reference.
 * @param target - maximum dimensions, hard byte limit, and preferred byte target.
 * @param policy - resolved size-reduction controls.
 * @param signal - optional cancellation for cache I/O and image transformation.
 * @returns verified request bytes and deterministic variant identity.
 */
export async function readRequestImageFile(
  root: string,
  attachment: StoredImageAttachment,
  target: ImageRequestTarget,
  policy: RequestImageResizePolicy,
  signal?: AbortSignal,
): Promise<RequestImageAttachment> {
  signal?.throwIfAborted();
  validateTarget(target);
  const source = await probeImage(attachment.data);
  const variantId = requestImageVariantId(attachment.ref, target, policy);
  const hash = String(variantId).slice("sha256:".length);
  const path = cachePath(root, hash);
  const cached = await readCached(path, target, source.hasAlpha, signal);
  const created =
    cached ?? (await createRequestImage(attachment, target, policy, signal));
  const version =
    cached ??
    (created.data === attachment.data
      ? { ...created, hasAlpha: source.hasAlpha }
      : await verifyRequestImage(created, source.hasAlpha));
  signal?.throwIfAborted();
  if (cached === undefined && version.data !== attachment.data) {
    await writeCached(path, version.data);
  }
  return {
    variantId,
    attachment: attachment.ref,
    data: version.data,
    mediaType: version.mediaType,
    bytes: version.data.byteLength,
    width: version.width,
    height: version.height,
    depth: "uchar",
    space: "srgb",
    hasAlpha: version.hasAlpha,
  };
}

/** Persistent content-addressed local attachment store backed by Rust N-API codecs. */
export class RustAttachmentStore extends AttachmentStore {
  static Config: z<Config> = z.object({
    dshHome: z.string(),
    maxImageBytes: z.number().step(1).min(1).default(DEFAULT_MAX_IMAGE_BYTES),
    maxImagesPerMessage: z.number().step(1).min(1).default(DEFAULT_MAX_IMAGES_PER_MESSAGE),
    maxMessageImageBytes: z.number().step(1).min(1).default(DEFAULT_MAX_MESSAGE_IMAGE_BYTES),
    maxImagePixels: z.number().step(1).min(1).default(DEFAULT_MAX_IMAGE_PIXELS),
    maxImageDimension: z.number().step(1).min(1).default(DEFAULT_MAX_IMAGE_DIMENSION),
    normalizedImageMaxPixels: z
      .number()
      .step(1)
      .min(1)
      .default(DEFAULT_NORMALIZED_IMAGE_MAX_PIXELS),
    normalizedImageMaxDimension: z
      .number()
      .step(1)
      .min(1)
      .default(DEFAULT_NORMALIZED_IMAGE_MAX_DIMENSION),
    normalizedImageMaxBytes: z
      .number()
      .step(1)
      .min(1)
      .default(DEFAULT_NORMALIZED_IMAGE_MAX_BYTES),
    requestImageMinShrinkFactor: z
      .number()
      .min(1 + Number.EPSILON)
      .max(Number.MAX_VALUE)
      .default(DEFAULT_REQUEST_IMAGE_MIN_SHRINK_FACTOR),
    requestImageByteHeadroom: z
      .number()
      .min(Number.MIN_VALUE)
      .max(1)
      .default(DEFAULT_REQUEST_IMAGE_BYTE_HEADROOM),
    imageCompressionConcurrency: z
      .number()
      .step(1)
      .min(1)
      .max(MAX_IMAGE_COMPRESSION_CONCURRENCY)
      .default(DEFAULT_IMAGE_COMPRESSION_CONCURRENCY),
  });

  /** Absolute versioned storage root. */
  readonly root: string;
  readonly imageLimits: ImageAttachmentLimits;
  /** Resolved provider-independent normalization policy. */
  readonly normalizationPolicy: Readonly<NormalizationPolicy>;
  /** Resolved instance-level compression limit. */
  readonly imageCompressionConcurrency: number;
  private readonly requestImageResizePolicy: Readonly<RequestImageResizePolicy>;
  private readonly cacheRoot: string;
  private readonly compression: CompressionLimiter;
  private readonly requestInflight = new Map<string, SharedRequest<RequestImageAttachment>>();

  constructor(ctx: Context, config: Config = {}) {
    super(ctx);
    const dshHome = resolveDshHome(config.dshHome);
    this.root = join(dshHome, "attachments", "v1");
    this.cacheRoot = dshCachePath({ dshHome }, "attachments");
    this.imageLimits = Object.freeze({
      maxImageBytes: config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
      maxImagesPerMessage: config.maxImagesPerMessage ?? DEFAULT_MAX_IMAGES_PER_MESSAGE,
      maxMessageImageBytes: config.maxMessageImageBytes ?? DEFAULT_MAX_MESSAGE_IMAGE_BYTES,
      maxImagePixels: config.maxImagePixels ?? DEFAULT_MAX_IMAGE_PIXELS,
      maxImageDimension: config.maxImageDimension ?? DEFAULT_MAX_IMAGE_DIMENSION,
      mediaTypes: Object.freeze(["image/png", "image/jpeg", "image/webp", "image/gif"] as const),
    });
    this.normalizationPolicy = Object.freeze({
      maxPixels: config.normalizedImageMaxPixels ?? DEFAULT_NORMALIZED_IMAGE_MAX_PIXELS,
      maxDimension:
        config.normalizedImageMaxDimension ?? DEFAULT_NORMALIZED_IMAGE_MAX_DIMENSION,
      maxBytes: config.normalizedImageMaxBytes ?? DEFAULT_NORMALIZED_IMAGE_MAX_BYTES,
    });
    const minShrinkFactor =
      config.requestImageMinShrinkFactor ?? DEFAULT_REQUEST_IMAGE_MIN_SHRINK_FACTOR;
    const byteHeadroom =
      config.requestImageByteHeadroom ?? DEFAULT_REQUEST_IMAGE_BYTE_HEADROOM;
    if (!Number.isFinite(minShrinkFactor) || minShrinkFactor <= 1) {
      throw new Error(
        "attachment-local: requestImageMinShrinkFactor must be a finite number greater than one",
      );
    }
    if (!Number.isFinite(byteHeadroom) || byteHeadroom <= 0 || byteHeadroom > 1) {
      throw new Error(
        "attachment-local: requestImageByteHeadroom must be a finite number in (0, 1]",
      );
    }
    this.requestImageResizePolicy = Object.freeze({ minShrinkFactor, byteHeadroom });
    const compressionConcurrency =
      config.imageCompressionConcurrency ?? DEFAULT_IMAGE_COMPRESSION_CONCURRENCY;
    if (
      !Number.isSafeInteger(compressionConcurrency) ||
      compressionConcurrency < 1 ||
      compressionConcurrency > MAX_IMAGE_COMPRESSION_CONCURRENCY
    ) {
      throw new Error(
        `attachment-local: imageCompressionConcurrency must be an integer from 1 through ${MAX_IMAGE_COMPRESSION_CONCURRENCY}`,
      );
    }
    this.imageCompressionConcurrency = compressionConcurrency;
    this.compression = new CompressionLimiter(compressionConcurrency);
  }

  async validateImage(input: SaveImageAttachment): Promise<void> {
    if (!isNativeLoaded()) {
      await this.compression.run(async () => {
        const upstream = await loadUpstreamFallback("ATTACHMENT_WRITE_FAILED");
        await upstream.validateImageFile(input, this.imageLimits, this.normalizationPolicy);
      });
      return;
    }
    await this.compression.run(() =>
      validateImageFile(input, this.imageLimits, this.normalizationPolicy),
    );
  }

  override async saveImages(
    inputs: readonly SaveImageAttachment[],
  ): Promise<readonly ImageAttachmentRef[]> {
    this.validateImageBatch(inputs);
    const nativeReady = isNativeLoaded();
    const prepared = await Promise.all(
      inputs.map((input) =>
        this.compression.run(async () => {
          if (!nativeReady) {
            const upstream = await loadUpstreamFallback("ATTACHMENT_WRITE_FAILED");
            return upstream.prepareImageFile(input, this.imageLimits, this.normalizationPolicy);
          }
          return prepareImageFile(input, this.imageLimits, this.normalizationPolicy);
        }),
      ),
    );
    const refs: ImageAttachmentRef[] = [];
    for (const image of prepared) refs.push(await commitPreparedImageFile(this.root, image));
    return refs;
  }

  async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    const prepared = await this.compression.run(async () => {
      if (!isNativeLoaded()) {
        const upstream = await loadUpstreamFallback("ATTACHMENT_WRITE_FAILED");
        return upstream.prepareImageFile(input, this.imageLimits, this.normalizationPolicy);
      }
      return prepareImageFile(input, this.imageLimits, this.normalizationPolicy);
    });
    return commitPreparedImageFile(this.root, prepared);
  }

  async readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
    if (!isNativeLoaded()) {
      const upstream = await loadUpstreamFallback("ATTACHMENT_READ_FAILED");
      return upstream.readImageFile(this.root, ref, signal);
    }
    return readImageFile(this.root, ref, signal);
  }

  override imageHostPath(ref: ImageAttachmentRef): string {
    return normalizedImagePath(this.root, ref);
  }

  override async saveFile(input: SaveFileAttachment): Promise<FileAttachmentRef> {
    return saveFileVerbatim(this.root, input);
  }

  override async saveFileStream(input: SaveFileStreamAttachment): Promise<FileAttachmentRef> {
    return saveFileStreamVerbatim(this.root, input);
  }

  override readFileStream(
    ref: FileAttachmentRef,
    signal?: AbortSignal,
  ): AsyncIterable<Uint8Array> {
    return readFileStreamVerbatim(this.root, ref, signal);
  }

  override fileHostPath(ref: FileAttachmentRef): string {
    return storedFilePath(this.root, ref);
  }

  override async readImageRequest(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestImageAttachment> {
    return this.requestVersion(ref, target, undefined, signal);
  }

  private requestVersion(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget,
    stored: StoredImageAttachment | undefined,
    signal: AbortSignal | undefined,
  ): Promise<RequestImageAttachment> {
    signal?.throwIfAborted();
    const variantId = requestImageVariantId(ref, target, this.requestImageResizePolicy);
    const key = String(variantId);
    let operation = this.requestInflight.get(key);
    if (operation?.controller.signal.aborted) {
      this.requestInflight.delete(key);
      operation = undefined;
    }
    if (operation === undefined) {
      const shared = new SharedRequest<RequestImageAttachment>((sharedSignal) =>
        this.compression.run(async () => {
          const resolvedStored = stored ?? (await this.readImage(ref, sharedSignal));
          if (!isNativeLoaded()) {
            const upstream = await loadUpstreamFallback("ATTACHMENT_READ_FAILED");
            return upstream.readRequestImageFile(
              this.cacheRoot,
              resolvedStored,
              target,
              this.requestImageResizePolicy,
              sharedSignal,
            );
          }
          return readRequestImageFile(
            this.cacheRoot,
            resolvedStored,
            target,
            this.requestImageResizePolicy,
            sharedSignal,
          );
        }),
      );
      operation = shared;
      this.requestInflight.set(key, shared);
      void shared.promise
        .finally(() => {
          if (this.requestInflight.get(key) === shared) this.requestInflight.delete(key);
        })
        .catch(() => {});
    }
    return operation.wait(signal);
  }
}

export default RustAttachmentStore;
