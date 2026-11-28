import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Normalizes message text for consistent hashing and stop-word matching.
 * @param {string} text
 * @returns {string}
 */
export function normalizeText(text) {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Computes SHA-256 hash of normalized text.
 * @param {string} text
 * @returns {string}
 */
export function hashText(text) {
  return crypto.createHash('sha256').update(normalizeText(text)).digest('hex');
}

/**
 * File-backed JSON storage for deduplication, contacted users, and rate limits.
 */
export class HistoryStorage {
  /**
   * @param {string} filePath
   * @param {object} options
   * @param {number} options.ttlDays
   * @param {number} options.maxPerHour
   * @param {number} options.maxPerDay
   */
  constructor(filePath, { ttlDays = 7, maxPerHour = 3, maxPerDay = 20 } = {}) {
    this.filePath = path.resolve(filePath);
    this.ttlMs = ttlDays * DAY_MS;
    this.maxPerHour = maxPerHour;
    this.maxPerDay = maxPerDay;
    this.state = {
      processedHashes: {},
      contactedUsers: {},
      sentTimestamps: [],
      peerFloodUntil: 0,
      pendingVacancies: {},
    };
    this.load();
    this.cleanup();
  }

  /**
   * Loads state from disk, initializing a fresh file if missing or corrupted.
   */
  load() {
    if (!fs.existsSync(this.filePath)) {
      this.save();
      return;
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = {
        processedHashes:
          parsed && typeof parsed.processedHashes === 'object' && !Array.isArray(parsed.processedHashes)
            ? parsed.processedHashes
            : {},
        contactedUsers:
          parsed && typeof parsed.contactedUsers === 'object' && !Array.isArray(parsed.contactedUsers)
            ? parsed.contactedUsers
            : {},
        sentTimestamps: Array.isArray(parsed?.sentTimestamps)
          ? parsed.sentTimestamps.filter((ts) => typeof ts === 'number')
          : [],
        peerFloodUntil: typeof parsed?.peerFloodUntil === 'number' ? parsed.peerFloodUntil : 0,
        pendingVacancies:
          parsed && typeof parsed.pendingVacancies === 'object' && !Array.isArray(parsed.pendingVacancies)
            ? parsed.pendingVacancies
            : {},
      };
    } catch (error) {
      console.error(`[Storage] Failed to read ${this.filePath}, starting fresh:`, error.message);
      this.save();
    }
  }

  /**
   * Persists state atomically via temporary file + rename.
   */
  save() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  /**
   * Removes records older than TTL (7 days) and sent timestamps older than 24h.
   */
  cleanup() {
    const now = Date.now();
    const cutoff = now - this.ttlMs;
    const dayCutoff = now - DAY_MS;
    let changed = false;

    for (const [hash, ts] of Object.entries(this.state.processedHashes)) {
      if (typeof ts !== 'number' || ts < cutoff) {
        delete this.state.processedHashes[hash];
        changed = true;
      }
    }

    for (const [key, ts] of Object.entries(this.state.contactedUsers)) {
      if (typeof ts !== 'number' || ts < cutoff) {
        delete this.state.contactedUsers[key];
        changed = true;
      }
    }

    const filteredTimestamps = this.state.sentTimestamps.filter((ts) => ts >= dayCutoff);
    if (filteredTimestamps.length !== this.state.sentTimestamps.length) {
      this.state.sentTimestamps = filteredTimestamps;
      changed = true;
    }

    if (this.state.peerFloodUntil > 0 && this.state.peerFloodUntil <= now) {
      this.state.peerFloodUntil = 0;
      changed = true;
    }

    for (const [id, item] of Object.entries(this.state.pendingVacancies)) {
      if (!item || typeof item.createdAt !== 'number' || item.createdAt < cutoff) {
        delete this.state.pendingVacancies[id];
        changed = true;
      }
    }

    if (changed) {
      this.save();
    }
  }

  /**
   * Checks whether a normalized text hash was already processed within TTL.
   * @param {string} hash
   * @returns {boolean}
   */
  isHashProcessed(hash) {
    this.cleanup();
    return Boolean(this.state.processedHashes[hash]);
  }

  /**
   * Marks a text hash as processed.
   * @param {string} hash
   */
  markHashProcessed(hash) {
    this.state.processedHashes[hash] = Date.now();
    this.save();
  }

  /**
   * Checks if any of the user identifiers (senderId or @usernames) were already contacted.
   * @param {object} params
   * @param {string | null} [params.senderId]
   * @param {string[]} [params.usernames]
   * @returns {boolean}
   */
  isUserContacted({ senderId = null, usernames = [] } = {}) {
    this.cleanup();
    if (senderId && this.state.contactedUsers[`id:${senderId}`]) {
      return true;
    }
    for (const username of usernames) {
      const normalized = username.replace(/^@/, '').toLowerCase();
      if (normalized && this.state.contactedUsers[`username:${normalized}`]) {
        return true;
      }
    }
    return false;
  }

  /**
   * Records that a user was contacted (or attempted) so we do not message them again.
   * @param {object} params
   * @param {string | null} [params.senderId]
   * @param {string | null} [params.username]
   */
  markUserContacted({ senderId = null, username = null } = {}) {
    const now = Date.now();
    if (senderId) {
      this.state.contactedUsers[`id:${senderId}`] = now;
    }
    if (username) {
      const normalized = username.replace(/^@/, '').toLowerCase();
      if (normalized) {
        this.state.contactedUsers[`username:${normalized}`] = now;
      }
    }
    this.save();
  }

  /**
   * Checks hourly/daily rate limits and active PEER_FLOOD cooldown.
   * @returns {{ allowed: boolean, reason?: string, hourlyCount: number, dailyCount: number }}
   */
  canSendResponse() {
    this.cleanup();
    const now = Date.now();

    if (this.state.peerFloodUntil > now) {
      const remainingMin = Math.ceil((this.state.peerFloodUntil - now) / 60_000);
      return {
        allowed: false,
        reason: `Active PEER_FLOOD cooldown (${remainingMin} min left)`,
        hourlyCount: this.getHourlyCount(now),
        dailyCount: this.state.sentTimestamps.length,
      };
    }

    const hourlyCount = this.getHourlyCount(now);
    const dailyCount = this.state.sentTimestamps.length;

    if (hourlyCount >= this.maxPerHour) {
      return {
        allowed: false,
        reason: `Hourly limit reached (${hourlyCount}/${this.maxPerHour})`,
        hourlyCount,
        dailyCount,
      };
    }

    if (dailyCount >= this.maxPerDay) {
      return {
        allowed: false,
        reason: `Daily limit reached (${dailyCount}/${this.maxPerDay})`,
        hourlyCount,
        dailyCount,
      };
    }

    return { allowed: true, hourlyCount, dailyCount };
  }

  /**
   * @param {number} [now]
   * @returns {number}
   */
  getHourlyCount(now = Date.now()) {
    const hourCutoff = now - HOUR_MS;
    return this.state.sentTimestamps.filter((ts) => ts >= hourCutoff).length;
  }

  /**
   * Records a successful DM response timestamp for rate limiting.
   */
  recordSentResponse() {
    this.state.sentTimestamps.push(Date.now());
    this.save();
  }

  /**
   * Sets a cooldown after encountering PEER_FLOOD to protect the account.
   * @param {number} hours
   */
  setPeerFloodCooldown(hours) {
    this.state.peerFloodUntil = Date.now() + hours * HOUR_MS;
    this.save();
  }

  /**
   * Saves a pending vacancy card so inline buttons can act on it later.
   * @param {string} id
   * @param {object} data
   */
  savePendingVacancy(id, data) {
    this.state.pendingVacancies[id] = {
      ...data,
      createdAt: Date.now(),
    };
    this.save();
  }

  /**
   * Retrieves a pending vacancy by ID.
   * @param {string} id
   * @returns {object | null}
   */
  getPendingVacancy(id) {
    return this.state.pendingVacancies[id] || null;
  }

  /**
   * Updates fields on a pending vacancy.
   * @param {string} id
   * @param {object} patch
   */
  updatePendingVacancy(id, patch) {
    if (!this.state.pendingVacancies[id]) return;
    this.state.pendingVacancies[id] = {
      ...this.state.pendingVacancies[id],
      ...patch,
    };
    this.save();
  }

  /**
   * Removes a pending vacancy after it is accepted or rejected.
   * @param {string} id
   */
  deletePendingVacancy(id) {
    if (this.state.pendingVacancies[id]) {
      delete this.state.pendingVacancies[id];
      this.save();
    }
  }
}
