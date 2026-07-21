export const STORAGE_KEY = "courseMediaEngineJobsV1";
export const QUEUE_ALARM = "course-media-engine-queue";
export const MAX_JOBS = 40;
export const MAX_SOURCES_PER_JOB = 500;

export const JOB_STATES = Object.freeze({
  SCANNING: "scanning",
  READY: "ready",
  RUNNING: "running",
  COMPLETED: "completed",
  PARTIAL: "partial",
  FAILED: "failed"
});

export const SOURCE_STATES = Object.freeze({
  AVAILABLE: "available",
  QUEUED: "queued",
  PROCESSING: "processing",
  DOWNLOADING: "downloading",
  COMPLETED: "completed",
  REJECTED: "rejected",
  FAILED: "failed"
});

export const HEAVY_KINDS = new Set(["hls", "mp4", "webm", "mov", "loom"]);

export const REJECTION_MESSAGES = Object.freeze({
  dash: "DASH no es compatible en esta versión.",
  drm: "La reproducción usa EME/DRM y no se intentará descifrar.",
  encrypted: "La lista HLS está cifrada y no se intentará descifrar.",
  live: "Las transmisiones en vivo no se descargan.",
  preview: "La fuente parece ser un preview corto.",
  unsupported: "El formato no es compatible.",
  unauthorized: "La fuente requiere una integración oficial del propietario."
});
