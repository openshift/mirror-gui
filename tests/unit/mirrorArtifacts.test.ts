import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  isUuid,
  resolveOperationMirrorDir,
  listArchives,
  walkWorkingDir,
  readWorkingDirFile,
  MirrorArtifactError,
} from '../../server/mirrorArtifacts.js';

const fsp = fs.promises;

const SAMPLE_UUID = 'a1b2c3d4-e5f6-4789-a123-0123456789ab';

describe('isUuid', () => {
  it('accepts a well-formed uuid', () => {
    expect(isUuid(SAMPLE_UUID)).toBe(true);
    expect(isUuid(SAMPLE_UUID.toUpperCase())).toBe(true);
  });

  it('rejects non-uuid strings', () => {
    expect(isUuid('default')).toBe(false);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid('')).toBe(false);
  });
});

describe('resolveOperationMirrorDir', () => {
  const mirrorBaseDir = '/app/data/mirrors';

  it('resolves a destination that matches mirrorBaseDir/operationId', () => {
    const expected = path.join(mirrorBaseDir, SAMPLE_UUID);
    expect(resolveOperationMirrorDir(mirrorBaseDir, SAMPLE_UUID, expected)).toBe(expected);
  });

  it('rejects a destination of .../mirrors/default', () => {
    expect(() =>
      resolveOperationMirrorDir(mirrorBaseDir, SAMPLE_UUID, path.join(mirrorBaseDir, 'default')),
    ).toThrow(MirrorArtifactError);
  });

  it('rejects a destination that escapes mirrorBaseDir', () => {
    expect(() =>
      resolveOperationMirrorDir(mirrorBaseDir, SAMPLE_UUID, path.join(mirrorBaseDir, '..', 'escaped')),
    ).toThrow(MirrorArtifactError);
  });

  it('rejects a non-uuid operation id even if the path otherwise matches', () => {
    const notAUuid = 'default';
    expect(() =>
      resolveOperationMirrorDir(mirrorBaseDir, notAUuid, path.join(mirrorBaseDir, notAUuid)),
    ).toThrow(MirrorArtifactError);
  });
});

describe('file-system backed helpers', () => {
  let tmpRoot: string;
  let mirrorDir: string;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mirror-artifacts-test-'));
    mirrorDir = path.join(tmpRoot, SAMPLE_UUID);
    await fsp.mkdir(mirrorDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  describe('listArchives', () => {
    it('accepts well-formed oc-mirror v2 archive names', async () => {
      await fsp.writeFile(path.join(mirrorDir, 'mirror_000001.tar'), 'a');
      await fsp.writeFile(path.join(mirrorDir, 'mirror_000002.tar'), 'bb');

      const archives = await listArchives(mirrorDir);
      expect(archives).toEqual([
        { name: 'mirror_000001.tar', size: 1, sequence: 1 },
        { name: 'mirror_000002.tar', size: 2, sequence: 2 },
      ]);
    });

    it('rejects a filename with the wrong extension', async () => {
      await fsp.writeFile(path.join(mirrorDir, 'mirror_000001.tar.gz'), 'a');
      expect(await listArchives(mirrorDir)).toEqual([]);
    });

    it('skips a symlink named like an archive', async () => {
      const realFile = path.join(mirrorDir, 'real.tar');
      await fsp.writeFile(realFile, 'a');
      await fsp.symlink(realFile, path.join(mirrorDir, 'mirror_000001.tar'));
      expect(await listArchives(mirrorDir)).toEqual([]);
    });

    it('ignores a tar sitting inside a subdirectory', async () => {
      const subdir = path.join(mirrorDir, 'nested');
      await fsp.mkdir(subdir);
      await fsp.writeFile(path.join(subdir, 'mirror_000001.tar'), 'a');
      expect(await listArchives(mirrorDir)).toEqual([]);
    });

    it('returns an empty list when the mirror directory has no archives', async () => {
      expect(await listArchives(mirrorDir)).toEqual([]);
    });
  });

  describe('walkWorkingDir', () => {
    it('reports exists:false when working-dir is absent', async () => {
      const result = await walkWorkingDir(mirrorDir);
      expect(result.exists).toBe(false);
      expect(result.entries).toEqual([]);
    });

    it('lists a nested file', async () => {
      const nestedDir = path.join(mirrorDir, 'working-dir', 'cluster-resources');
      await fsp.mkdir(nestedDir, { recursive: true });
      await fsp.writeFile(path.join(nestedDir, 'idms-oc-mirror.yaml'), 'kind: Foo\n');

      const result = await walkWorkingDir(mirrorDir);
      expect(result.exists).toBe(true);
      expect(result.entries).toEqual([
        {
          name: 'cluster-resources',
          type: 'directory',
          children: [
            { name: 'idms-oc-mirror.yaml', type: 'file', size: 10 },
          ],
        },
      ]);
    });

    it('does not follow a symlink out of working-dir', async () => {
      const workingDir = path.join(mirrorDir, 'working-dir');
      await fsp.mkdir(workingDir, { recursive: true });

      const outsideDir = path.join(tmpRoot, 'outside');
      await fsp.mkdir(outsideDir, { recursive: true });
      await fsp.writeFile(path.join(outsideDir, 'secret.yaml'), 'leaked');

      await fsp.symlink(outsideDir, path.join(workingDir, 'escape-link'));

      const result = await walkWorkingDir(mirrorDir);
      expect(result.exists).toBe(true);
      expect(result.entries).toEqual([]);
    });
  });

  describe('readWorkingDirFile', () => {
    beforeEach(async () => {
      await fsp.mkdir(path.join(mirrorDir, 'working-dir', 'cluster-resources'), { recursive: true });
      await fsp.writeFile(
        path.join(mirrorDir, 'working-dir', 'cluster-resources', 'idms-oc-mirror.yaml'),
        'kind: ImageDigestMirrorSet\n',
      );
    });

    it('returns text content for a .yaml file under cluster-resources/', async () => {
      const result = await readWorkingDirFile(tmpRoot, mirrorDir, 'cluster-resources/idms-oc-mirror.yaml');
      expect(result.path).toBe('cluster-resources/idms-oc-mirror.yaml');
      expect(result.content).toBe('kind: ImageDigestMirrorSet\n');
    });

    it('rejects a path containing ..', async () => {
      await expect(readWorkingDirFile(tmpRoot, mirrorDir, '../secret')).rejects.toMatchObject({ status: 400 });
    });

    it('rejects an absolute path', async () => {
      await expect(readWorkingDirFile(tmpRoot, mirrorDir, '/etc/passwd')).rejects.toMatchObject({ status: 400 });
    });

    it('rejects a .tar file as an unsupported type', async () => {
      await fsp.writeFile(path.join(mirrorDir, 'working-dir', 'archive.tar'), 'binary');
      await expect(readWorkingDirFile(tmpRoot, mirrorDir, 'archive.tar')).rejects.toMatchObject({ status: 415 });
    });

    it('rejects a file larger than 1 MB', async () => {
      await fsp.writeFile(
        path.join(mirrorDir, 'working-dir', 'big.log'),
        Buffer.alloc(1_048_577, 'x'),
      );
      await expect(readWorkingDirFile(tmpRoot, mirrorDir, 'big.log')).rejects.toMatchObject({ status: 413 });
    });

    it('rejects a file when the operation directory itself is a symlink escaping the base', async () => {
      const outsideDir = path.join(path.dirname(tmpRoot), `outside-mirror-${Date.now()}`);
      await fsp.mkdir(path.join(outsideDir, 'working-dir'), { recursive: true });
      await fsp.writeFile(path.join(outsideDir, 'working-dir', 'secret.yaml'), 'leaked');

      const escapedUuid = 'b2c3d4e5-f6a7-4890-b234-123456789abc';
      const escapedMirrorDir = path.join(tmpRoot, escapedUuid);
      await fsp.symlink(outsideDir, escapedMirrorDir);

      try {
        await expect(
          readWorkingDirFile(tmpRoot, escapedMirrorDir, 'secret.yaml'),
        ).rejects.toMatchObject({ status: 404 });
      } finally {
        await fsp.unlink(escapedMirrorDir).catch(() => {});
        await fsp.rm(outsideDir, { recursive: true, force: true });
      }
    });
  });
});
