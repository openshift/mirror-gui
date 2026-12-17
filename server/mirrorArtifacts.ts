import fs from 'fs';
import path from 'path';

const fsp = fs.promises;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ARCHIVE_NAME_RE = /^mirror_(\d{6})\.tar$/;
const ALLOWED_TEXT_EXTENSIONS = new Set(['.yaml', '.yml', '.json', '.log', '.txt', '.md']);
const MAX_PREVIEW_SIZE = 1_048_576;

export class MirrorArtifactError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface ArchiveEntry {
  name: string;
  size: number;
  sequence: number | null;
}

export interface TreeEntry {
  name: string;
  type: 'file' | 'directory';
  size?: number;
  children?: TreeEntry[];
}

export interface WorkingDirResult {
  path: string;
  exists: boolean;
  entries: TreeEntry[];
}

export function isUuid(id: string): boolean {
  return UUID_RE.test(id);
}

/** Returns the operation's mirror directory, or throws if `mirrorDestination` is not exactly `mirrorBaseDir/operationId`. */
export function resolveOperationMirrorDir(
  mirrorBaseDir: string,
  operationId: string,
  mirrorDestination: string,
): string {
  const resolvedBase = path.resolve(mirrorBaseDir);
  const expected = path.resolve(resolvedBase, operationId);
  const resolvedDestination = path.resolve(mirrorDestination || '');

  if (!isUuid(operationId) || resolvedDestination !== expected) {
    throw new MirrorArtifactError('Invalid mirror destination', 400);
  }

  if (resolvedDestination !== resolvedBase && !resolvedDestination.startsWith(resolvedBase + path.sep)) {
    throw new MirrorArtifactError('Invalid mirror destination', 400);
  }

  return resolvedDestination;
}

export async function listArchives(mirrorDir: string): Promise<ArchiveEntry[]> {
  let names: string[];
  try {
    names = await fsp.readdir(mirrorDir);
  } catch {
    return [];
  }

  const archives: ArchiveEntry[] = [];
  for (const name of names) {
    const match = ARCHIVE_NAME_RE.exec(name);
    if (!match) continue;

    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(path.join(mirrorDir, name));
    } catch {
      continue;
    }

    if (stat.isSymbolicLink() || !stat.isFile()) continue;

    archives.push({ name, size: stat.size, sequence: parseInt(match[1], 10) });
  }

  archives.sort((a, b) => a.name.localeCompare(b.name));
  return archives;
}

const MAX_TREE_DEPTH = 8;

async function walkDir(dir: string, depth: number): Promise<TreeEntry[]> {
  if (depth > MAX_TREE_DEPTH) {
    return [];
  }

  let dirents: fs.Dirent[];
  try {
    dirents = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const entries: TreeEntry[] = [];
  for (const dirent of dirents) {
    if (dirent.name === '.' || dirent.name === '..') continue;

    const fullPath = path.join(dir, dirent.name);
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(fullPath);
    } catch {
      continue;
    }

    if (stat.isSymbolicLink()) continue;

    if (stat.isDirectory()) {
      entries.push({
        name: dirent.name,
        type: 'directory',
        children: await walkDir(fullPath, depth + 1),
      });
    } else if (stat.isFile()) {
      entries.push({ name: dirent.name, type: 'file', size: stat.size });
    }
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return entries;
}

export async function walkWorkingDir(mirrorDir: string): Promise<WorkingDirResult> {
  const root = path.join(mirrorDir, 'working-dir');

  try {
    const stat = await fsp.lstat(root);
    if (!stat.isDirectory()) {
      return { path: root, exists: false, entries: [] };
    }
  } catch {
    return { path: root, exists: false, entries: [] };
  }

  return { path: root, exists: true, entries: await walkDir(root, 0) };
}

export async function readWorkingDirFile(
  mirrorBaseDir: string,
  mirrorDir: string,
  relativePath: string,
): Promise<{ path: string; content: string }> {
  if (
    !relativePath ||
    path.isAbsolute(relativePath) ||
    relativePath.startsWith('/') ||
    relativePath.includes('..') ||
    relativePath.includes('\\')
  ) {
    throw new MirrorArtifactError('Invalid file path', 400);
  }

  const root = path.join(mirrorDir, 'working-dir');
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, relativePath);

  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new MirrorArtifactError('Invalid file path', 400);
  }

  const ext = path.extname(target).toLowerCase();
  if (!ALLOWED_TEXT_EXTENSIONS.has(ext)) {
    throw new MirrorArtifactError('Unsupported file type', 415);
  }

  // Resolve symlinked directory components before opening the file itself (open() below
  // guards the final path component against a symlink target). realRoot must itself still
  // land inside the trusted physical base — otherwise, if the operation's UUID folder (or
  // its working-dir) were swapped for a symlink, realDir and realRoot would both resolve
  // into the attacker-controlled location and trivially "contain" each other.
  let realBase: string;
  let realRoot: string;
  let realDir: string;
  try {
    [realBase, realRoot, realDir] = await Promise.all([
      fsp.realpath(path.resolve(mirrorBaseDir)),
      fsp.realpath(resolvedRoot),
      fsp.realpath(path.dirname(target)),
    ]);
  } catch {
    throw new MirrorArtifactError('File not found', 404);
  }

  if (realRoot !== realBase && !realRoot.startsWith(realBase + path.sep)) {
    throw new MirrorArtifactError('File not found', 404);
  }

  if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
    throw new MirrorArtifactError('File not found', 404);
  }

  let fileHandle: fs.promises.FileHandle;
  try {
    fileHandle = await fsp.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    throw new MirrorArtifactError('File not found', 404);
  }

  try {
    const stat = await fileHandle.stat();
    if (!stat.isFile()) {
      throw new MirrorArtifactError('File not found', 404);
    }
    if (stat.size > MAX_PREVIEW_SIZE) {
      throw new MirrorArtifactError('File too large to preview', 413);
    }

    // Read through the already-opened, no-follow-validated descriptor (never reopen by
    // path), and cap the read itself so a file that grows after the stat check above
    // can't exceed the preview bound.
    const buffer = Buffer.alloc(MAX_PREVIEW_SIZE + 1);
    let position = 0;
    while (position < buffer.length) {
      const { bytesRead } = await fileHandle.read(buffer, position, buffer.length - position, position);
      if (bytesRead === 0) break;
      position += bytesRead;
    }

    if (position > MAX_PREVIEW_SIZE) {
      throw new MirrorArtifactError('File too large to preview', 413);
    }

    const content = buffer.toString('utf8', 0, position);
    return { path: relativePath, content };
  } finally {
    await fileHandle.close().catch(() => {});
  }
}

export const ARCHIVE_FILENAME_PATTERN = ARCHIVE_NAME_RE;
