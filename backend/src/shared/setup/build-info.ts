// src/shared/setup/build-info.ts

/**
 * Which build this server is: the app version from package.json, plus the commit and build
 * time the image was built from. The Docker build takes them as build arguments (GIT_SHA,
 * BUILD_TIME) and keeps them as INTERAKT_GIT_SHA / INTERAKT_BUILD_TIME; a build without them,
 * or `npm run dev`, has neither and says "unknown build".
 */

import pkg from '../../../package.json';

export interface BuildInfo {
  /** The app version, as in package.json */
  version: string;
  /** The commit the image was built from (lower-case hex), or null when the build didn't say */
  commit: string | null;
  /** When the image was built, as an ISO 8601 UTC time, or null when the build didn't say */
  builtAt: string | null;
}

const COMMIT = /^[0-9a-f]{7,40}$/i;

export function getBuildInfo(env: Partial<Record<string, string>> = process.env): BuildInfo {
  const commit = env.INTERAKT_GIT_SHA?.trim() ?? '';
  const builtAt = env.INTERAKT_BUILD_TIME?.trim() ?? '';
  const time = builtAt ? new Date(builtAt) : null;
  return {
    version: pkg.version,
    commit: COMMIT.test(commit) ? commit.toLowerCase() : null,
    builtAt: time && !Number.isNaN(time.getTime()) ? time.toISOString() : null,
  };
}

/** One line for people: "0.1.1 · b8ac759 · built 2026-12-01 14:02 UTC", or "0.1.1 · unknown build" */
export function describeBuild(info: BuildInfo): string {
  if (!info.commit) return `${info.version} · unknown build`;
  const built = info.builtAt ? ` · built ${info.builtAt.slice(0, 16).replace('T', ' ')} UTC` : '';
  return `${info.version} · ${info.commit.slice(0, 7)}${built}`;
}
