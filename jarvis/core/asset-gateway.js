"use strict";

const crypto = require("node:crypto");
const { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");

const DEFAULT_ALLOWED_MIME_TYPES = Object.freeze([
  "audio/wav", "audio/mpeg", "audio/mp4", "audio/webm",
  "video/mp4", "video/webm",
  "image/png", "image/jpeg", "image/webp"
]);

function detectMimeType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return "image/png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WAVE") return "audio/wav";
  if (buffer.toString("ascii", 0, 3) === "ID3" || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return "audio/mpeg";
  if (buffer.toString("ascii", 4, 8) === "ftyp") return detectMp4MimeType(buffer);
  if (buffer.subarray(0, 4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]))) return detectWebmMimeType(buffer);
  return null;
}

function readIsoBmffBoxes(buffer, start, end) {
  const boxes = [];
  let offset = start;
  while (offset < end) {
    if (end - offset < 8) return null;
    const size32 = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    let headerSize = 8;
    let size;
    if (size32 === 1) {
      if (end - offset < 16) return null;
      const largeSize = buffer.readBigUInt64BE(offset + 8);
      if (largeSize > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      size = Number(largeSize);
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - offset;
    } else {
      size = size32;
    }
    if (size < headerSize || offset + size > end) return null;
    boxes.push({ type, payloadStart: offset + headerSize, end: offset + size });
    offset += size;
    if (size32 === 0) break;
  }
  return offset === end ? boxes : null;
}

function detectMp4MimeType(buffer) {
  const topLevel = readIsoBmffBoxes(buffer, 0, buffer.length);
  if (!topLevel || !topLevel.some((box) => box.type === "ftyp")) return null;
  const moov = topLevel.find((box) => box.type === "moov");
  if (!moov) return null;
  const movieBoxes = readIsoBmffBoxes(buffer, moov.payloadStart, moov.end);
  if (!movieBoxes) return null;

  let hasAudioTrack = false;
  let hasVideoTrack = false;
  for (const track of movieBoxes.filter((box) => box.type === "trak")) {
    const trackBoxes = readIsoBmffBoxes(buffer, track.payloadStart, track.end);
    if (!trackBoxes) return null;
    const media = trackBoxes.find((box) => box.type === "mdia");
    if (!media) continue;
    const mediaBoxes = readIsoBmffBoxes(buffer, media.payloadStart, media.end);
    if (!mediaBoxes) return null;
    const handler = mediaBoxes.find((box) => box.type === "hdlr");
    if (!handler || handler.end - handler.payloadStart < 12) continue;
    const handlerType = buffer.toString("ascii", handler.payloadStart + 8, handler.payloadStart + 12);
    if (handlerType === "soun") hasAudioTrack = true;
    if (handlerType === "vide") hasVideoTrack = true;
  }

  if (hasVideoTrack) return "video/mp4";
  if (hasAudioTrack) return "audio/mp4";
  return null;
}


function readEbmlVint(buffer, offset, isSize = false) {
  if (!Buffer.isBuffer(buffer) || offset < 0 || offset >= buffer.length) return null;
  const first = buffer[offset];
  if (first === 0) return null;
  let marker = 0x80;
  let length = 1;
  while (length <= 8 && (first & marker) === 0) {
    marker >>= 1;
    length++;
  }
  if (length > 8 || offset + length > buffer.length) return null;
  if (!isSize && length > 4) return null;
  let value = BigInt(isSize ? (first & (marker - 1)) : first);
  for (let i = 1; i < length; i++) {
    value = (value << 8n) | BigInt(buffer[offset + i]);
  }
  const unknown = isSize && value === ((1n << BigInt(7 * length)) - 1n);
  return { length, value, unknown };
}

function readEbmlElement(buffer, offset, parentEnd) {
  const id = readEbmlVint(buffer, offset, false);
  if (!id) return null;
  const size = readEbmlVint(buffer, offset + id.length, true);
  if (!size) return null;
  const dataStart = offset + id.length + size.length;
  if (dataStart > parentEnd) return null;
  if (size.unknown) {
    return { id: id.value, dataStart, end: parentEnd, unknownSize: true };
  }
  if (size.value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const byteLength = Number(size.value);
  if (byteLength > parentEnd - dataStart) return null;
  return { id: id.value, dataStart, end: dataStart + byteLength, unknownSize: false };
}

function readEbmlChildren(buffer, start, end) {
  const children = [];
  let offset = start;
  while (offset < end) {
    const element = readEbmlElement(buffer, offset, end);
    if (!element || element.unknownSize || element.end <= offset) return null;
    children.push(element);
    offset = element.end;
  }
  return offset === end ? children : null;
}

function readEbmlUnsigned(buffer, start, end) {
  if (end <= start || end - start > 8) return null;
  let value = 0n;
  for (let offset = start; offset < end; offset++) {
    value = (value << 8n) | BigInt(buffer[offset]);
  }
  return value;
}

function detectWebmMimeType(buffer) {
  const header = readEbmlElement(buffer, 0, buffer.length);
  if (!header || header.id !== 0x1a45dfa3n || header.unknownSize) return null;
  const headerFields = readEbmlChildren(buffer, header.dataStart, header.end);
  if (!headerFields) return null;
  const docTypes = headerFields.filter(field => field.id === 0x4282n);
  if (docTypes.length !== 1 ||
      buffer.toString("ascii", docTypes[0].dataStart, docTypes[0].end) !== "webm") return null;

  let offset = header.end;
  let segment = null;
  while (offset < buffer.length) {
    const element = readEbmlElement(buffer, offset, buffer.length);
    if (!element) return null;
    if (element.id === 0x18538067n) {
      segment = element;
      break;
    }
    if (element.unknownSize || element.end <= offset) return null;
    offset = element.end;
  }
  if (!segment) return null;

  const segmentEnd = segment.unknownSize ? buffer.length : segment.end;
  let segmentOffset = segment.dataStart;
  while (segmentOffset < segmentEnd) {
    const element = readEbmlElement(buffer, segmentOffset, segmentEnd);
    if (!element) return null;
    if (element.id === 0x1654ae6bn) {
      const trackElements = readEbmlChildren(buffer, element.dataStart, element.end);
      if (!trackElements) return null;
      let hasAudioTrack = false;
      let hasVideoTrack = false;
      let trackCount = 0;
      for (const track of trackElements) {
        if (track.id !== 0xaen) continue;
        trackCount++;
        const fields = readEbmlChildren(buffer, track.dataStart, track.end);
        if (!fields) return null;
        const trackTypes = fields.filter(field => field.id === 0x83n);
        if (trackTypes.length !== 1) return null;
        const type = readEbmlUnsigned(buffer, trackTypes[0].dataStart, trackTypes[0].end);
        if (type === null) return null;
        if (type === 1n) hasVideoTrack = true;
        if (type === 2n) hasAudioTrack = true;
      }
      if (trackCount === 0) return null;
      if (hasVideoTrack) return "video/webm";
      if (hasAudioTrack) return "audio/webm";
      return null;
    }
    if (element.unknownSize || element.end <= segmentOffset) return null;
    segmentOffset = element.end;
  }
  return null;
}

function validateKey(key) {
  if (typeof key !== "string" || !key || key.length > 1024 || key.startsWith("/") ||
      key.includes("\\") || /[\u0000-\u001f\u007f]/.test(key) ||
      key.split("/").some((part) => part === "." || part === "..")) {
    throw new TypeError("Invalid asset key");
  }
  return key;
}

async function toBuffer(body, maxBytes) {
  if (Buffer.isBuffer(body)) {
    if (body.length > maxBytes) throw new RangeError("Asset exceeds maximum size");
    return body;
  }
  if (body instanceof Uint8Array) {
    if (body.byteLength > maxBytes) throw new RangeError("Asset exceeds maximum size");
    return Buffer.from(body);
  }
  // Consume streaming bodies incrementally so the size limit is enforced before buffering.
  if (body && typeof body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let size = 0;
    for await (const chunk of body) {
      const part = Buffer.from(chunk);
      size += part.length;
      if (size > maxBytes) throw new RangeError("Asset exceeds maximum size");
      chunks.push(part);
    }
    return Buffer.concat(chunks, size);
  }
  throw new TypeError("Unsupported object body: bounded async iterable required");
}

function createR2ObjectStore({ accountId, accessKeyId, secretAccessKey, client } = {}) {
  let s3 = client;
  if (!s3) {
    if (![accountId, accessKeyId, secretAccessKey].every((v) => typeof v === "string" && v.length > 0)) {
      throw new TypeError("R2 account credentials are required");
    }
    s3 = new S3Client({
      region: "auto",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId, secretAccessKey }
    });
  }
  return Object.freeze({
    putObject: ({ bucket, key, body, contentType, metadata }) =>
      s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, Metadata: metadata })),
    headObject: ({ bucket, key }) =>
      s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key })),
    getObject: ({ bucket, key }) =>
      s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
  });
}

function createAssetGateway({ objectStore, bucket, commitAssetMetadata, maxBytes = 100 * 1024 * 1024,
  allowedMimeTypes = DEFAULT_ALLOWED_MIME_TYPES } = {}) {
  if (!objectStore || !["putObject", "headObject", "getObject"].every((name) => typeof objectStore[name] === "function")) {
    throw new TypeError("A compatible objectStore is required");
  }
  if (typeof bucket !== "string" || !bucket) throw new TypeError("A bucket is required");
  if (typeof commitAssetMetadata !== "function") throw new TypeError("commitAssetMetadata is required");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError("maxBytes must be a positive safe integer");
  const allowed = new Set(allowedMimeTypes);

  return Object.freeze({
    async upload({ key, body, mimeType, ownerId, source = "unknown" } = {}) {
      const safeKey = validateKey(key);
      const bytes = await toBuffer(body, maxBytes);
      if (bytes.length === 0) throw new TypeError("Empty assets are not accepted");
      if (!allowed.has(mimeType)) throw new TypeError("MIME type is not allowed");
      const detected = detectMimeType(bytes);
      if (detected !== mimeType) throw new TypeError("Declared MIME type does not match file signature");
      const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      const assetId = crypto.randomUUID();

      await objectStore.putObject({
        bucket, key: safeKey, body: bytes, contentType: mimeType,
        metadata: { assetid: assetId, sha256 }
      });
      const head = await objectStore.headObject({ bucket, key: safeKey });
      if (Number(head.ContentLength) !== bytes.length || head.ContentType !== mimeType ||
          String(head.Metadata?.sha256 || "").toLowerCase() !== sha256) {
        throw new Error("Stored asset verification failed");
      }

      const asset = Object.freeze({
        assetId, bucket, key: safeKey, ownerId: ownerId || null, source,
        mimeType, sizeBytes: bytes.length, sha256, verified: true
      });
      // This callback must atomically persist the Asset Registry row and append-only audit event in Neon.
      // If it fails, the uploaded object is intentionally left for reconciliation; it is not silently deleted.
      await commitAssetMetadata(asset);
      return asset;
    },

    async download({ key, expectedSha256, expectedMimeType } = {}) {
      const safeKey = validateKey(key);
      if (typeof expectedSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
        throw new TypeError("A valid expected SHA-256 is required");
      }
      const result = await objectStore.getObject({ bucket, key: safeKey });
      const declaredLength = result.ContentLength == null ? null : Number(result.ContentLength);
      if (declaredLength !== null && Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw new RangeError("Asset exceeds maximum size");
      }
      const bytes = await toBuffer(result.Body, maxBytes);
      const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      const mimeType = result.ContentType;
      if (expectedMimeType && mimeType !== expectedMimeType) throw new Error("Stored MIME type mismatch");
      if (!allowed.has(mimeType) || detectMimeType(bytes) !== mimeType) throw new Error("Downloaded MIME verification failed");
      if (Number(result.ContentLength ?? bytes.length) !== bytes.length ||
          sha256 !== expectedSha256.toLowerCase() ||
          String(result.Metadata?.sha256 || "").toLowerCase() !== sha256) {
        throw new Error("Downloaded asset integrity verification failed");
      }
      return Object.freeze({ body: bytes, mimeType, sizeBytes: bytes.length, sha256, verified: true });
    }
  });
}

module.exports = { createAssetGateway, createR2ObjectStore, detectMimeType, validateKey };
