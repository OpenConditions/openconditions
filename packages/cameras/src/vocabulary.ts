import type { CAMERA_STATUSES } from "@openconditions/model-roads";

/** The model's camera types. */
export const CAMERA_TYPES = ["traffic", "landscape", "city", "weather", "beach", "other"] as const;
export const STREAM_TYPES = ["hls", "rtsp", "mjpeg", "webrtc", "mp4"] as const;
export const MOUNTINGS = [
  "gantry",
  "pole",
  "bridge",
  "vehicle",
  "wall",
  "ceiling",
  "building",
  "doorbell",
  "unknown",
] as const;
/** What a camera's image licence allows: republish the image, or only link to it. */
export const IMAGE_REDISTRIBUTIONS = ["allowed", "link_only", "unknown"] as const;

export type CameraType = (typeof CAMERA_TYPES)[number];
export type CameraStatus = (typeof CAMERA_STATUSES)[number];
export type StreamType = (typeof STREAM_TYPES)[number];
export type Mounting = (typeof MOUNTINGS)[number];
export type ImageRedistribution = (typeof IMAGE_REDISTRIBUTIONS)[number];

/**
 * An encoded dot, slash or backslash, which an upstream may decode into a
 * segment climbing out of an image host's path prefix: refused in a feed's
 * `imageHosts` entry and in a still's path below one.
 */
export const ENCODED_SEPARATOR = /%(?:2e|2f|5c)/i;
