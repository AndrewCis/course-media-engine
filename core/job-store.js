import { JOB_STATES, MAX_JOBS, MAX_SOURCES_PER_JOB, SOURCE_STATES, STORAGE_KEY } from "./constants.js";
import { sourceFingerprint } from "./url.js";
import { rejectionFor } from "./source-selector.js";

function now() {
  return new Date().toISOString();
}

export function createJobRecord({ id = crypto.randomUUID(), tabId, title, pageUrl, platform = "generic-page" }) {
  const timestamp = now();
  return {
    id,
    tabId,
    title: title || "Página sin título",
    pageUrl,
    platform,
    state: JOB_STATES.SCANNING,
    frames: {},
    sources: {},
    rejections: [],
    errors: [],
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

export function mergeJobObservations(job, frameId, observations) {
  const next = structuredClone(job);
  const timestamp = now();
  next.frames[String(frameId)] = { lastSeenAt: timestamp, count: observations.length };
  for (const observation of observations.slice(0, MAX_SOURCES_PER_JOB)) {
    const fingerprint = sourceFingerprint(observation);
    if (!fingerprint || fingerprint.endsWith("|")) continue;
    const previous = next.sources[fingerprint] || {};
    const rejection = rejectionFor(observation);
    next.sources[fingerprint] = {
      ...previous,
      ...observation,
      id: fingerprint,
      jobId: next.id,
      tabId: next.tabId,
      frameId,
      recordingKey: observation.recordingKey || `${observation.pageUrl || next.pageUrl}|${observation.title || next.title}`,
      state: rejection ? SOURCE_STATES.REJECTED : (previous.state || SOURCE_STATES.AVAILABLE),
      rejection: rejection || null,
      firstSeenAt: previous.firstSeenAt || timestamp,
      updatedAt: timestamp
    };
  }
  next.rejections = Object.values(next.sources)
    .filter((source) => source.rejection)
    .map((source) => ({ sourceId: source.id, ...source.rejection }));
  next.state = Object.values(next.sources).some((source) => !source.rejection) ? JOB_STATES.READY : JOB_STATES.SCANNING;
  next.updatedAt = timestamp;
  return next;
}

export class JobStore {
  #lock = Promise.resolve();

  async readAll() {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    return stored[STORAGE_KEY] || {};
  }

  async transact(mutator) {
    const operation = this.#lock.then(async () => {
      const jobs = await this.readAll();
      const result = await mutator(jobs) || jobs;
      const ordered = Object.values(result)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .slice(0, MAX_JOBS);
      const limited = Object.fromEntries(ordered.map((job) => [job.id, job]));
      await chrome.storage.local.set({ [STORAGE_KEY]: limited });
      return limited;
    });
    this.#lock = operation.catch(() => {});
    return operation;
  }

  async upsert(job) {
    const jobs = await this.transact((items) => ({ ...items, [job.id]: job }));
    return jobs[job.id];
  }

  async update(jobId, updater) {
    let updated = null;
    await this.transact((jobs) => {
      if (!jobs[jobId]) return jobs;
      updated = updater(structuredClone(jobs[jobId]));
      if (updated) {
        updated.updatedAt = now();
        jobs[jobId] = updated;
      }
      return jobs;
    });
    return updated;
  }

  async remove(jobId) {
    await this.transact((jobs) => {
      delete jobs[jobId];
      return jobs;
    });
  }
}
