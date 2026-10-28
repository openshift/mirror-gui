import { describe, it, expect, beforeAll } from 'vitest';
import { UI_REQUEST_HEADER } from '../uiRequestHeader.js';
import fs from 'fs';
import path from 'path';
import { __routeTestHooks } from '../../server/index.js';
import { getTestApp } from './helpers/testApp.js';

describe('Operators API', () => {
  let request: Awaited<ReturnType<typeof getTestApp>>;

  beforeAll(async () => {
    request = await getTestApp();
  });

  describe('GET /api/operators', () => {
    it('returns operator names from prefetched data', async () => {
      const res = await request.get('/api/operators');
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body).toContain('advanced-cluster-management');
      expect(res.body).toContain('openshift-pipelines-operator-rh');
    });

    it('returns operators for a specific catalog', async () => {
      const res = await request.get('/api/operators').query({
        catalog: 'registry.redhat.io/redhat/redhat-operator-index:v4.21',
      });
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body).toContain('advanced-cluster-management');
      expect(res.body).toContain('odf-operator');
    });

    it('returns detailed operators with channels', async () => {
      const res = await request.get('/api/operators').query({
        catalog: 'registry.redhat.io/redhat/redhat-operator-index:v4.21',
        detailed: 'true',
      });
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);

      const acm = res.body.find((op: { name: string }) => op.name === 'advanced-cluster-management');
      expect(acm).toBeDefined();
      // The UI preselects defaultChannel out of allChannels, so a default that is absent
      // from the list leaves nothing selected. Pinning the exact channel name instead only
      // tracks upstream catalog releases: it broke when ACM's default moved to release-2.17.
      expect(typeof acm.defaultChannel).toBe('string');
      expect(acm.defaultChannel).not.toBe('');
      expect(acm.allChannels).toContain(acm.defaultChannel);
      // It must be the catalog's declared default, not just any listed channel. Reading it
      // from the catalog data the test server loads (the fixture in CI, synced data on a dev
      // machine) keeps that check exact without pinning a release name.
      const catalogFile = path.resolve(
        import.meta.dirname, '../../catalog-data/redhat-operator-index/v4.21/operators.json',
      );
      const declared = JSON.parse(fs.readFileSync(catalogFile, 'utf8'))
        .find((op: { name: string }) => op.name === 'advanced-cluster-management');
      expect(acm.defaultChannel).toBe(declared.defaultChannel);
      // ACM publishes several concurrent release channels, so the list must hold more than
      // the default. Their names are asserted by shape for the same reason as above.
      expect(acm.allChannels.length).toBeGreaterThan(1);
      expect(acm.allChannels.every((channel: string) => /^release-\d+\.\d+$/.test(channel))).toBe(true);
    });

    it('returns 500 when the operators route handler fails (no catalog filter)', async () => {
      __routeTestHooks.failNextOperatorsGet = true;
      const res = await request.get('/api/operators');
      expect(res.status).toBe(500);
      expect(res.body).toHaveProperty('error');
      expect(String(res.body.error)).toMatch(/Failed to get operators/i);
    });
  });

  describe('POST /api/operators/refresh-cache', () => {
    it('returns success', async () => {
      const res = await request.post('/api/operators/refresh-cache').set(UI_REQUEST_HEADER, '1');
      expect(res.status).toBe(200);
      expect(res.body.message).toContain('refreshed');
    });
  });

  describe('GET /api/operators/:operator/versions', () => {
    it('returns versions for a known operator', async () => {
      const res = await request.get('/api/operators/advanced-cluster-management/versions').query({
        catalog: 'registry.redhat.io/redhat/redhat-operator-index:v4.21',
      });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('versions');
      expect(res.body.versions).toContain('2.16.0');
    });

    it('returns versions filtered by channel', async () => {
      const res = await request.get('/api/operators/advanced-cluster-management/versions').query({
        catalog: 'registry.redhat.io/redhat/redhat-operator-index:v4.21',
        channel: 'release-2.15',
      });
      expect(res.status).toBe(200);
      expect(res.body.versions).toContain('2.15.0');
      expect(res.body.versions).toContain('2.15.1');
    });

    it('returns 404 for nonexistent operator', async () => {
      const res = await request.get('/api/operators/nonexistent-operator-xyz/versions');
      expect(res.status).toBe(404);
      expect(res.body.error).toContain('not found');
    });
  });

  describe('GET /api/operator-channels/:operator', () => {
    it('returns channels for a known operator', async () => {
      const res = await request.get('/api/operator-channels/advanced-cluster-management');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('channels');
      expect(res.body.channels.length).toBeGreaterThanOrEqual(1);
      expect(res.body).toHaveProperty('name', 'advanced-cluster-management');
      expect(res.body).toHaveProperty('defaultChannel');
      res.body.channels.forEach((ch: { name: string }) => {
        expect(typeof ch.name).toBe('string');
        expect(ch.name.length).toBeGreaterThan(0);
      });
    });

    it('returns 404 for nonexistent operator', async () => {
      const res = await request.get('/api/operator-channels/nonexistent-operator-xyz');
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/operators/channels', () => {
    it('returns 400 when catalogUrl and operatorName are missing', async () => {
      const res = await request.get('/api/operators/channels');
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('required');
    });

    it('returns 400 when only catalogUrl is provided', async () => {
      const res = await request.get('/api/operators/channels').query({
        catalogUrl: 'registry.redhat.io/redhat/redhat-operator-index:v4.21',
      });
      expect(res.status).toBe(400);
    });

    it('returns 400 when only operatorName is provided', async () => {
      const res = await request.get('/api/operators/channels').query({
        operatorName: 'some-operator',
      });
      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/operators/:operator/dependencies', () => {
    it('returns dependencies for odf-operator from fixture', async () => {
      const res = await request.get('/api/operators/odf-operator/dependencies').query({
        catalogUrl: 'registry.redhat.io/redhat/redhat-operator-index:v4.21',
      });
      expect(res.status).toBe(200);
      expect(res.body.operator).toBe('odf-operator');
      expect(res.body.dependencies.length).toBeGreaterThanOrEqual(1);
      const depNames = res.body.dependencies.map((d: { packageName: string }) => d.packageName);
      expect(depNames).toContain('mcg-operator');
    });

    it('returns empty dependencies for unknown operator', async () => {
      const res = await request.get('/api/operators/nonexistent-operator-xyz/dependencies');
      expect(res.status).toBe(200);
      expect(res.body.dependencies).toEqual([]);
      expect(res.body.message).toContain('No dependencies');
    });
  });
});
