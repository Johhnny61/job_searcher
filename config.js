import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

const preDotenvLowerHistoryCheck =
  process.env.HISTORY_CHECK === undefined && process.env.history_check !== undefined
    ? process.env.history_check
    : undefined;

dotenv.config();

/**
 * Normalizes a chat identifier from env (username, t.me link, or numeric ID).
 * @param {string} raw
 * @returns {string}
 */
function normalizeChatIdentifier(raw) {
  let value = raw.trim();
  value = value.replace(/^https?:\/\/t\.me\//i, '').replace(/^t\.me\//i, '');
  value = value.replace(/\/+$/, '');
  // Keep invite links like "+hash" or "joinchat/hash", strip trailing path segments otherwise
  if (value.includes('/') && !value.startsWith('joinchat/')) {
    value = value.split('/')[0];
  }
  return value;
}

/**
 * Parses an integer env variable with validation and default fallback.
 * @param {string | undefined} raw
 * @param {number} defaultValue
 * @param {string} name
 * @returns {number}
 */
function parseIntEnv(raw, defaultValue, name) {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid integer value for ${name}: "${raw}"`);
  }
  return parsed;
}

/**
 * Parses a boolean value ('true'/'false', '1'/'0', 'yes'/'no') with validation and default fallback.
 * @param {string | undefined} raw
 * @param {boolean} defaultValue
 * @param {string} name
 * @returns {boolean}
 */
export function parseBooleanEnv(raw, defaultValue, name) {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const normalized = raw.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new Error(`Invalid boolean value for ${name}: "${raw}" (expected true or false)`);
}

/**
 * Loads SESSION_STRING from env or fallback session file if present.
 * @param {string} sessionFile
 * @returns {string}
 */
function loadSessionString(sessionFile) {
  const fromEnv = process.env.SESSION_STRING?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const resolvedPath = path.resolve(sessionFile);
  if (fs.existsSync(resolvedPath)) {
    return fs.readFileSync(resolvedPath, 'utf8').trim();
  }
  return '';
}

/**
 * Loads and validates application configuration from environment variables.
 * @param {object} [options]
 * @param {boolean} [options.authOnly=false] When true, only API_ID and API_HASH are required.
 * @returns {object}
 */
export function loadConfig({ authOnly = false } = {}) {
  const apiIdRaw = process.env.API_ID?.trim();
  const apiHash = process.env.API_HASH?.trim();
  const botToken = process.env.BOT_TOKEN?.trim() || '';
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() || '';
  const targetChatsRaw = process.env.TARGET_CHATS?.trim() || '';
  const reportChatRaw = process.env.REPORT_CHAT_ID?.trim() || '';

  const missing = [];
  if (!apiIdRaw) missing.push('API_ID');
  if (!apiHash) missing.push('API_HASH');
  if (!authOnly) {
    if (!botToken) missing.push('BOT_TOKEN');
    if (!geminiApiKey) missing.push('GEMINI_API_KEY');
    if (!targetChatsRaw) missing.push('TARGET_CHATS');
    if (!reportChatRaw) missing.push('REPORT_CHAT_ID');
  }

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  const apiId = Number.parseInt(apiIdRaw, 10);
  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new Error(`API_ID must be a positive integer, got: "${apiIdRaw}"`);
  }

  const targetChats = targetChatsRaw
    ? targetChatsRaw.split(',').map(normalizeChatIdentifier).filter(Boolean)
    : [];

  if (!authOnly && targetChats.length === 0) {
    throw new Error('TARGET_CHATS must contain at least one chat username or ID.');
  }

  const sessionFile = process.env.SESSION_FILE?.trim() || './session.txt';
  const historyFile = process.env.HISTORY_FILE?.trim() || './history.json';

  const reportThreadRaw = process.env.REPORT_THREAD_ID?.trim();
  const reportThreadId = reportThreadRaw
    ? parseIntEnv(reportThreadRaw, 0, 'REPORT_THREAD_ID')
    : undefined;

  const acceptedThreadRaw = process.env.ACCEPTED_THREAD_ID?.trim();
  const acceptedThreadId = acceptedThreadRaw
    ? parseIntEnv(acceptedThreadRaw, 0, 'ACCEPTED_THREAD_ID')
    : undefined;

  const rejectedThreadRaw = process.env.REJECTED_THREAD_ID?.trim();
  const rejectedThreadId = rejectedThreadRaw
    ? parseIntEnv(rejectedThreadRaw, 0, 'REJECTED_THREAD_ID')
    : undefined;

  const minDelayMs = parseIntEnv(process.env.MIN_DELAY_MS, 30_000, 'MIN_DELAY_MS');
  const maxDelayMs = parseIntEnv(process.env.MAX_DELAY_MS, 90_000, 'MAX_DELAY_MS');

  if (minDelayMs < 0 || maxDelayMs < minDelayMs) {
    throw new Error(`Invalid delay range: MIN_DELAY_MS=${minDelayMs}, MAX_DELAY_MS=${maxDelayMs}`);
  }

  const historyCheckRaw =
    preDotenvLowerHistoryCheck !== undefined
      ? preDotenvLowerHistoryCheck
      : process.env.HISTORY_CHECK?.trim()
        ? process.env.HISTORY_CHECK
        : process.env.history_check;

  return {
    apiId,
    apiHash,
    botToken,
    sessionString: loadSessionString(sessionFile),
    sessionFile: path.resolve(sessionFile),
    historyFile: path.resolve(historyFile),

    targetChats,
    reportChatId: normalizeChatIdentifier(reportChatRaw),
    reportThreadId,
    acceptedThreadId,
    rejectedThreadId,

    geminiApiKey,
    geminiModels: (process.env.GEMINI_MODELS?.trim() || 'gemma-4-26b-a4b-it,gemini-flash-lite-latest,gemini-3-flash-preview,gemini-3.1-flash-lite,gemini-3.5-flash-lite,gemini-3.6-flash')
      .split(',')
      .map((m) => m.replace(/['"\s]/g, '').replace(/^models\//, ''))
      .filter(Boolean),
    // Legacy single-model field kept for reference but not used in ai.js
    geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash',
    portfolioUrl: process.env.PORTFOLIO_URL?.trim() || 'https://github.com/your-username',

    port: parseIntEnv(process.env.PORT, 3000, 'PORT'),
    maxResponsesPerHour: parseIntEnv(process.env.MAX_RESPONSES_PER_HOUR, 3, 'MAX_RESPONSES_PER_HOUR'),
    maxResponsesPerDay: parseIntEnv(process.env.MAX_RESPONSES_PER_DAY, 20, 'MAX_RESPONSES_PER_DAY'),
    minDelayMs,
    maxDelayMs,
    historyTtlDays: parseIntEnv(process.env.HISTORY_TTL_DAYS, 7, 'HISTORY_TTL_DAYS'),
    historyCheck: parseBooleanEnv(historyCheckRaw, true, 'HISTORY_CHECK'),
    historyScanLimit: parseIntEnv(process.env.HISTORY_SCAN_LIMIT, 30, 'HISTORY_SCAN_LIMIT'),
    historyScanMaxAgeHours: parseIntEnv(process.env.HISTORY_SCAN_MAX_AGE_HOURS, 24, 'HISTORY_SCAN_MAX_AGE_HOURS'),
    minMessageLength: parseIntEnv(process.env.MIN_MESSAGE_LENGTH, 40, 'MIN_MESSAGE_LENGTH'),
    maxMessageLength: parseIntEnv(process.env.MAX_MESSAGE_LENGTH, 2500, 'MAX_MESSAGE_LENGTH'),
    peerFloodCooldownHours: parseIntEnv(process.env.PEER_FLOOD_COOLDOWN_HOURS, 12, 'PEER_FLOOD_COOLDOWN_HOURS'),
  };
}
