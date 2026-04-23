/**
 * config-loader
 * ─────────────
 * Architecture layer: Infrastructure (lowest). Reads Pieverse skill config.
 *
 * Config resolution order (first-match-wins):
 *   1. Environment variable (e.g. PRIVY_APP_ID)
 *   2. openclaw.json → skills.entries.<skill_slug>.env.<KEY>
 *   3. Throw, unless `optional: true`
 *
 * This lets the same code run in:
 *   • Pieverse hosted container (config comes from openclaw.json)
 *   • Local dev (config comes from env vars)
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// ─── openclaw.json discovery ────────────────────────────────────────────────

function resolveConfigPath() {
  if (process.env.OPENCLAW_CONFIG_PATH) {
    return process.env.OPENCLAW_CONFIG_PATH;
  }
  const home = os.homedir();
  return path.join(home, ".openclaw", "openclaw.json");
}

let cachedConfig = null;
let cachedConfigError = null;

function loadOpenclawConfig() {
  if (cachedConfig !== null) return cachedConfig;
  if (cachedConfigError !== null) return null;

  const p = resolveConfigPath();
  try {
    const raw = fs.readFileSync(p, "utf8");
    cachedConfig = JSON.parse(raw);
    return cachedConfig;
  } catch (err) {
    cachedConfigError = err;
    return null;
  }
}

/**
 * Find the suistody skill entry in openclaw.json.
 *
 * Skill slug may be "suistody", "suistody-query", or other variants
 * depending on how Pieverse decided to install it. We search for any
 * entry whose slug contains "suistody".
 */
function findSkillEntry(openclawConfig) {
  const entries = openclawConfig?.skills?.entries ?? {};
  for (const [slug, entry] of Object.entries(entries)) {
    if (slug.toLowerCase().includes("suistody")) {
      return { slug, entry };
    }
  }
  return null;
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Get a single config value by key.
 *
 * @param {string} key - e.g. "PRIVY_APP_ID"
 * @param {{ optional?: boolean, default?: string }} [options]
 * @returns {string | undefined}
 */
export function getConfig(key, options = {}) {
  // 1. Environment variable wins
  if (process.env[key]) {
    return process.env[key].trim();
  }

  // 2. openclaw.json skill entry
  const config = loadOpenclawConfig();
  if (config) {
    const skillEntry = findSkillEntry(config);
    const val = skillEntry?.entry?.env?.[key];
    if (typeof val === "string" && val.length > 0) {
      return val.trim();
    }
  }

  // 3. Default value
  if (options.default !== undefined) {
    return options.default;
  }

  // 4. Throw unless optional
  if (!options.optional) {
    throw new Error(
      `Missing config ${key}. Set it via Pieverse skill config field or the ${key} environment variable.`
    );
  }

  return undefined;
}

/**
 * Get multiple config values at once. Returns an object.
 * Any missing required keys cause a single aggregated error.
 *
 * @param {Record<string, { optional?: boolean, default?: string }>} spec
 * @returns {Record<string, string | undefined>}
 */
export function getConfigMulti(spec) {
  const result = {};
  const missing = [];
  for (const [key, opts] of Object.entries(spec)) {
    try {
      result[key] = getConfig(key, opts);
    } catch {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required config: ${missing.join(", ")}. Set them in the Pieverse skill config fields.`
    );
  }
  return result;
}

/**
 * Known defaults for Suistody.
 * Use this to get the standard package/network config.
 */
export function getSuistodyDefaults() {
  return {
    packageId:
      getConfig("PACKAGE_ID", {
        optional: true,
        default:
          "0x2475f6cb526ee358db80fa3addc01647f4f016e537a4edbeb8cb24a07364a49e",
      }) ?? "",
    network: getConfig("SUI_NETWORK", {
      optional: true,
      default: "testnet",
    }),
  };
}
