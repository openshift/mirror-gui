import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { getTestApp } from './helpers/testApp.js';

const fsp = fs.promises;

const SEEDED_OP_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

function seedOperation(opsDir: string, id: string, data: Record<string, unknown>) {
  return fsp.writeFile(path.join(opsDir, `${id}.json`), JSON.stringify(data, null, 2));
}

describe('Mirror artifacts API', () => {
  let request: Awaited<ReturnType<typeof getTestApp>>;
  let storageDir: string;
  let mirrorDir: string;

  beforeAll(async () => {
    request = await getTestApp();
    storageDir = process.env.STORAGE_DIR!;
    mirrorDir = path.join(storageDir, 'mirrors', SEEDED_OP_ID);

    await fsp.mkdir(mirrorDir, { recursive: true });
    await fsp.writeFile(path.join(mirrorDir, 'mirror_000001.tar'), 'fake-tar-contents');

    const workingDir = path.join(mirrorDir, 'working-dir');
    await fsp.mkdir(path.join(workingDir, 'cluster-resources'), { recursive: true });
    await fsp.mkdir(path.join(workingDir, 'logs'), { recursive: true });
    await fsp.writeFile(
      path.join(workingDir, 'cluster-resources', 'idms-oc-mirror.yaml'),
      'kind: ImageDigestMirrorSet\n',
    );
    await fsp.writeFile(
      path.join(workingDir, 'logs', 'mirroring_error.log'),
      'an error happened\n',
    );

    await seedOperation(path.join(storageDir, 'operations'), SEEDED_OP_ID, {
      id: SEEDED_OP_ID,
      name: `Mirror Operation ${SEEDED_OP_ID.slice(0, 8)}`,
      configFile: 'artifacts-test-config.yaml',
      mirrorDestination: mirrorDir,
      status: 'success',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      duration: 5,
      logs: [],
    });
  });

  afterAll(async () => {
    await fsp.rm(mirrorDir, { recursive: true, force: true });
    await fsp.unlink(path.join(storageDir, 'operations', `${SEEDED_OP_ID}.json`)).catch(() => {});
  });

  describe('GET /api/operations/:id/artifacts', () => {
    it('returns archives and the working-dir tree', async () => {
      const res = await request.get(`/api/operations/${SEEDED_OP_ID}/artifacts`);
      expect(res.status).toBe(200);
      expect(res.body.operationId).toBe(SEEDED_OP_ID);
      expect(res.body.configFile).toBe('artifacts-test-config.yaml');
      expect(res.body.archives).toEqual([
        { name: 'mirror_000001.tar', size: 'fake-tar-contents'.length, sequence: 1 },
      ]);
      expect(res.body.workingDir.exists).toBe(true);

      const names = res.body.workingDir.entries.map((e: { name: string }) => e.name).sort();
      expect(names).toEqual(['cluster-resources', 'logs']);
    });

    it('returns 404 for an unknown operation id', async () => {
      const res = await request.get('/api/operations/00000000-0000-4000-8000-000000000000/artifacts');
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Operation not found');
    });

    it('returns 400 when mirrorDestination points at mirrors/default', async () => {
      const badId = 'cccccccc-dddd-4eee-8fff-000000000000';
      await seedOperation(path.join(storageDir, 'operations'), badId, {
        id: badId,
        name: 'Bad Op',
        configFile: 'bad.yaml',
        mirrorDestination: path.join(storageDir, 'mirrors', 'default'),
        status: 'success',
        startedAt: new Date().toISOString(),
        logs: [],
      });

      try {
        const res = await request.get(`/api/operations/${badId}/artifacts`);
        expect(res.status).toBe(400);
        expect(res.body.error).toBeDefined();
      } finally {
        await fsp.unlink(path.join(storageDir, 'operations', `${badId}.json`)).catch(() => {});
      }
    });
  });

  describe('GET /api/operations/:id/archives/:filename', () => {
    it('streams the archive with download headers', async () => {
      const res = await request.get(`/api/operations/${SEEDED_OP_ID}/archives/mirror_000001.tar`);
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toContain('attachment');
      expect(res.headers['content-disposition']).toContain('mirror_000001.tar');
      expect(res.headers['content-type']).toContain('application/x-tar');
      const bodyText = res.text !== undefined
        ? res.text
        : Buffer.isBuffer(res.body) ? res.body.toString('utf8') : '';
      expect(bodyText).toBe('fake-tar-contents');
    });

    it('returns 400 for a filename containing a path traversal', async () => {
      const res = await request.get(`/api/operations/${SEEDED_OP_ID}/archives/${encodeURIComponent('../x')}`);
      expect(res.status).toBe(400);
    });

    it('returns 404 for a missing archive name', async () => {
      const res = await request.get(`/api/operations/${SEEDED_OP_ID}/archives/mirror_000009.tar`);
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/operations/:id/working-dir/file', () => {
    it('returns file contents for an allowed extension', async () => {
      const res = await request.get(`/api/operations/${SEEDED_OP_ID}/working-dir/file`)
        .query({ path: 'cluster-resources/idms-oc-mirror.yaml' });
      expect(res.status).toBe(200);
      expect(res.body.path).toBe('cluster-resources/idms-oc-mirror.yaml');
      expect(res.body.content).toBe('kind: ImageDigestMirrorSet\n');
    });

    it('returns 400 when path query parameter is missing', async () => {
      const res = await request.get(`/api/operations/${SEEDED_OP_ID}/working-dir/file`);
      expect(res.status).toBe(400);
    });

    it('returns 400 for a path containing ..', async () => {
      const res = await request.get(`/api/operations/${SEEDED_OP_ID}/working-dir/file`)
        .query({ path: '../secret' });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /api/operations/start creates a UUID mirror folder', () => {
    let fakeOcMirrorDir: string;
    let origPath: string;

    beforeAll(async () => {
      fakeOcMirrorDir = path.join(os.tmpdir(), `oc-mirror-fake-artifacts-${Date.now()}`);
      await fsp.mkdir(fakeOcMirrorDir, { recursive: true });
      const fakeScript = path.join(fakeOcMirrorDir, 'oc-mirror');
      await fsp.writeFile(fakeScript, '#!/bin/sh\nexit 0\n');
      await fsp.chmod(fakeScript, 0o755);
      origPath = process.env.PATH || '';
      process.env.PATH = `${fakeOcMirrorDir}:${origPath}`;
    });

    afterAll(async () => {
      process.env.PATH = origPath;
      await fsp.rm(fakeOcMirrorDir, { recursive: true, force: true });
    });

    it('creates data/mirrors/<operationId>/ and copies the yaml there', async () => {
      const configYaml = 'kind: ImageSetConfiguration\napiVersion: mirror.openshift.io/v2alpha1\nmirror:\n  platform: {}\n  operators: []\n  additionalImages: []';
      const configRes = await request.post('/api/config/save').send({
        config: configYaml,
        name: 'artifacts-start-config.yaml',
      });
      expect(configRes.status).toBe(200);

      const startRes = await request.post('/api/operations/start').send({
        configFile: 'artifacts-start-config.yaml',
      });
      expect(startRes.status).toBe(200);
      const { operationId, mirrorDestination } = startRes.body;
      expect(typeof operationId).toBe('string');
      expect(mirrorDestination).toBeDefined();
      expect(mirrorDestination.endsWith(operationId)).toBe(true);

      const expectedDir = path.join(storageDir, 'mirrors', operationId);
      const dirStat = await fsp.stat(expectedDir);
      expect(dirStat.isDirectory()).toBe(true);

      const copiedConfig = await fsp.readFile(
        path.join(expectedDir, 'artifacts-start-config.yaml'),
        'utf8',
      );
      expect(copiedConfig).toBe(configYaml);

      const opRecord = JSON.parse(
        await fsp.readFile(path.join(storageDir, 'operations', `${operationId}.json`), 'utf8'),
      );
      expect(opRecord.mirrorDestination.endsWith(operationId)).toBe(true);

      await request.delete(`/api/operations/${operationId}`);
    });
  });
});
