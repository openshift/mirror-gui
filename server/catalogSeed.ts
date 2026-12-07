import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { BUILTIN_CATALOG_TYPES } from './catalogSettings.js';

const fsp = fs.promises;
const INDEX_FILE = 'catalog-index.json';
const MARKER_FILE = '.seed.json';
// Scratch directories used while replacing the built-in catalogs during a refresh.
const STAGING_DIR = '.refresh-staging';
const PREVIOUS_DIR = '.refresh-previous';

/**
 * Records where the runtime catalog directory came from. `builtinHash` identifies the built-in
 * snapshot that was copied in; `redHatSyncedAt` is set once a full sync has replaced the
 * Red Hat catalogs, after which the built-in snapshot is never copied over them again.
 */
export interface SeedMarker {
  builtinHash: string;
  redHatSyncedAt?: string;
}

interface CatalogIndexFile {
  catalogs?: { catalog_type: string }[];
  ocp_versions?: string[];
  catalog_types?: string[];
  [key: string]: unknown;
}

export type RefreshResult = 'refreshed' | 'current' | 'skipped';

async function hashBuiltinSnapshot(builtinDir: string): Promise<string> {
  const content = await fsp.readFile(path.join(builtinDir, INDEX_FILE));
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** Returns the marker, or null when it is missing or unreadable (a runtime dir from before markers existed). */
export async function readSeedMarker(runtimeDir: string): Promise<SeedMarker | null> {
  try {
    const marker = JSON.parse(await fsp.readFile(path.join(runtimeDir, MARKER_FILE), 'utf8'));
    return typeof marker?.builtinHash === 'string' ? (marker as SeedMarker) : null;
  } catch {
    return null;
  }
}

/** Writes JSON to a temporary file next to `file`, then renames it over `file`, so readers never see a partial file. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tempFile = `${file}.tmp`;
  await fsp.writeFile(tempFile, JSON.stringify(value, null, 2));
  await fsp.rename(tempFile, file);
}

/** Copies the whole built-in snapshot into an empty runtime directory and records its hash. */
export async function seedRuntimeCatalogData(builtinDir: string, runtimeDir: string): Promise<void> {
  const builtinHash = await hashBuiltinSnapshot(builtinDir);
  await fsp.cp(builtinDir, runtimeDir, { recursive: true });
  await writeJsonAtomic(path.join(runtimeDir, MARKER_FILE), { builtinHash } satisfies SeedMarker);
}

/**
 * Brings a seeded runtime directory up to date with a newer built-in snapshot (for example after
 * a container upgrade). Only the built-in catalog types are replaced; external catalogs and their
 * index entries stay. Does nothing when the directory has no marker (its origin is unknown) or a
 * full sync has already produced Red Hat data, because that data is newer than any snapshot.
 */
export async function refreshSeededCatalogData(builtinDir: string, runtimeDir: string): Promise<RefreshResult> {
  const marker = await readSeedMarker(runtimeDir);
  if (!marker || marker.redHatSyncedAt) {
    return 'skipped';
  }
  const builtinHash = await hashBuiltinSnapshot(builtinDir);
  if (builtinHash === marker.builtinHash) {
    return 'current';
  }

  const builtinIndex: CatalogIndexFile = JSON.parse(await fsp.readFile(path.join(builtinDir, INDEX_FILE), 'utf8'));
  const runtimeIndex: CatalogIndexFile = JSON.parse(await fsp.readFile(path.join(runtimeDir, INDEX_FILE), 'utf8'));

  // Stage the whole new snapshot first, so a failed copy (ENOSPC, EIO) leaves the live data alone.
  // Leftovers from an interrupted refresh are discarded; the marker hash still differs, so the
  // refresh simply runs again.
  const stagingDir = path.join(runtimeDir, STAGING_DIR);
  const previousDir = path.join(runtimeDir, PREVIOUS_DIR);
  await fsp.rm(stagingDir, { recursive: true, force: true });
  await fsp.rm(previousDir, { recursive: true, force: true });
  await fsp.mkdir(stagingDir, { recursive: true });
  await fsp.mkdir(previousDir, { recursive: true });

  // Types whose live directory was moved aside, and whether a staged replacement was moved in.
  const published: { catalogType: string; hadPrevious: boolean; hasNew: boolean }[] = [];
  try {
    const staged = new Set<string>();
    for (const catalogType of BUILTIN_CATALOG_TYPES) {
      try {
        await fsp.cp(path.join(builtinDir, catalogType), path.join(stagingDir, catalogType), { recursive: true });
        staged.add(catalogType);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
    }

    for (const catalogType of BUILTIN_CATALOG_TYPES) {
      const target = path.join(runtimeDir, catalogType);
      const entry = { catalogType, hadPrevious: false, hasNew: false };
      published.push(entry);
      entry.hadPrevious = await moveIfExists(target, path.join(previousDir, catalogType));
      if (staged.has(catalogType)) {
        await fsp.rename(path.join(stagingDir, catalogType), target);
        entry.hasNew = true;
      }
    }

    const isBuiltin = (entry: { catalog_type: string }) => BUILTIN_CATALOG_TYPES.includes(entry.catalog_type);
    const mergedIndex: CatalogIndexFile = {
      ...runtimeIndex,
      ocp_versions: builtinIndex.ocp_versions,
      catalog_types: [...new Set([...(builtinIndex.catalog_types ?? []), ...(runtimeIndex.catalog_types ?? [])])],
      catalogs: [
        ...(builtinIndex.catalogs ?? []),
        ...(runtimeIndex.catalogs ?? []).filter((entry) => !isBuiltin(entry)),
      ],
    };
    // The index goes last: readers only see the new built-in entries once their data is in place.
    await writeJsonAtomic(path.join(runtimeDir, INDEX_FILE), mergedIndex);
  } catch (error: unknown) {
    // Put the previous generation back so the unchanged index keeps pointing at complete data.
    for (const entry of published.reverse()) {
      const target = path.join(runtimeDir, entry.catalogType);
      if (entry.hasNew) {
        await fsp.rm(target, { recursive: true, force: true });
      }
      if (entry.hadPrevious) {
        await fsp.rename(path.join(previousDir, entry.catalogType), target);
      }
    }
    await fsp.rm(stagingDir, { recursive: true, force: true });
    await fsp.rm(previousDir, { recursive: true, force: true });
    throw error;
  }

  await writeJsonAtomic(path.join(runtimeDir, MARKER_FILE), { builtinHash } satisfies SeedMarker);
  await fsp.rm(stagingDir, { recursive: true, force: true });
  await fsp.rm(previousDir, { recursive: true, force: true });
  return 'refreshed';
}

/** Renames `from` to `to`; returns false when `from` does not exist. */
async function moveIfExists(from: string, to: string): Promise<boolean> {
  try {
    await fsp.rename(from, to);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** Marks that a full sync produced Red Hat data, so the built-in snapshot must not replace it. */
export async function markRedHatSynced(runtimeDir: string): Promise<void> {
  const marker = await readSeedMarker(runtimeDir);
  if (!marker) {
    return;
  }
  await writeJsonAtomic(path.join(runtimeDir, MARKER_FILE), {
    ...marker,
    redHatSyncedAt: new Date().toISOString(),
  } satisfies SeedMarker);
}

/** True when the runtime index has a built-in catalog entry synced at or after `since` (ISO time). */
export async function builtinCatalogSyncedSince(runtimeDir: string, since: string): Promise<boolean> {
  try {
    const index = JSON.parse(await fsp.readFile(path.join(runtimeDir, INDEX_FILE), 'utf8'));
    const sinceMs = Date.parse(since);
    return (index.catalogs ?? []).some(
      (entry: { catalog_type: string; synced_at?: string }) =>
        BUILTIN_CATALOG_TYPES.includes(entry.catalog_type) &&
        entry.synced_at !== undefined &&
        Date.parse(entry.synced_at) >= sinceMs,
    );
  } catch {
    return false;
  }
}

/** True once Red Hat catalogs were synced, or when the directory predates markers (assume synced). */
export async function hasRedHatSyncData(runtimeDir: string): Promise<boolean> {
  try {
    await fsp.access(path.join(runtimeDir, INDEX_FILE), fs.constants.R_OK);
  } catch {
    return false;
  }
  const marker = await readSeedMarker(runtimeDir);
  return marker === null || marker.redHatSyncedAt !== undefined;
}
