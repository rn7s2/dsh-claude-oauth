/**
 * User-editable request settings: the retry budget and the stream idle
 * timeout. They live in the plugin's private data directory next to the
 * token file, so the settings page can change them without touching the
 * user's profile patch, and a change applies from the next request.
 */
import { join } from 'node:path';
import { pluginDataDir, readJsonFile, writeJsonFile } from './files.js';
import { ERROR_CODES } from './constants.js';
import { PluginError } from './errors.js';

/** Defaults: generous retries for a subscription route, a 5-minute idle timeout. */
export const DEFAULT_SETTINGS = Object.freeze({ maxRetries: 512, timeoutSeconds: 300 });

/** Inclusive bounds the settings page and the Host both enforce. */
export const SETTINGS_LIMITS = Object.freeze({
  maxRetries: Object.freeze({ min: 0, max: 10_000 }),
  timeoutSeconds: Object.freeze({ min: 1, max: 3_600 }),
});

/** `$DSH_HOME/claude-oauth/settings.json`. */
export function settingsPath() {
  return join(pluginDataDir(), 'settings.json');
}

/** True when `value` is an integer inside `limits`. */
function withinLimits(value, limits) {
  return Number.isInteger(value) && value >= limits.min && value <= limits.max;
}

/**
 * Validate a candidate from the settings page.
 * @throws {PluginError} INVALID_REQUEST when either field is missing or out of range.
 */
export function validateSettings(candidate) {
  const value = typeof candidate === 'object' && candidate !== null ? candidate : {};
  const { maxRetries, timeoutSeconds } = value;
  if (!withinLimits(maxRetries, SETTINGS_LIMITS.maxRetries)) {
    const { min, max } = SETTINGS_LIMITS.maxRetries;
    throw new PluginError(ERROR_CODES.INVALID_REQUEST, `maxRetries must be an integer from ${min} to ${max}.`);
  }
  if (!withinLimits(timeoutSeconds, SETTINGS_LIMITS.timeoutSeconds)) {
    const { min, max } = SETTINGS_LIMITS.timeoutSeconds;
    throw new PluginError(ERROR_CODES.INVALID_REQUEST, `timeoutSeconds must be an integer from ${min} to ${max}.`);
  }
  return { maxRetries, timeoutSeconds };
}

/**
 * Read the saved settings, field by field: a missing, unreadable, or
 * out-of-range field falls back to its default instead of failing startup.
 */
export async function loadSettings(path = settingsPath()) {
  let saved;
  try {
    saved = await readJsonFile(path);
  } catch {
    saved = undefined;
  }
  const value = typeof saved === 'object' && saved !== null ? saved : {};
  return {
    maxRetries: withinLimits(value.maxRetries, SETTINGS_LIMITS.maxRetries)
      ? value.maxRetries
      : DEFAULT_SETTINGS.maxRetries,
    timeoutSeconds: withinLimits(value.timeoutSeconds, SETTINGS_LIMITS.timeoutSeconds)
      ? value.timeoutSeconds
      : DEFAULT_SETTINGS.timeoutSeconds,
  };
}

/** Validate and persist settings atomically; returns the stored value. */
export async function saveSettings(candidate, path = settingsPath()) {
  const settings = validateSettings(candidate);
  await writeJsonFile(path, { version: 1, ...settings });
  return settings;
}
