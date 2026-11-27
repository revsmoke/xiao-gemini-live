import http from 'node:http';
import { describe, it, expect } from 'vitest';
import { CompanionServer } from '../src/server.js';
import { EchoGuard } from '../src/echo-guard.js';

function rawStatus(port: number, rawPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('CompanionServer HTTP hardening & EchoGuard partial updates', () => {
  it('blocks /snapshots/.. and /snapshots/. traversal without crashing and serves /api/health', async () => {
    const server = new CompanionServer({ port: 0, serialPortPath: '/dev/nonexistent-xiao-test' });
    const port = await server.start();
    try {
      const health = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(health.status).toBe(200);
      const body = (await health.json()) as { ok: boolean; model: string };
      expect(body.ok).toBe(true);
      expect(body.model).toBe('gemini-3.8-live');

      expect(await rawStatus(port, '/snapshots/.')).toBe(400);
      expect(await rawStatus(port, '/snapshots/..')).toBe(400);

      const indexRes = await fetch(`http://127.0.0.1:${port}/`);
      expect(indexRes.status).toBe(200);
      const html = await indexRes.text();
      expect(html).toContain('XIAO ESP32S3 Sense');
    } finally {
      await server.stop();
    }
  });

  it('preserves existing EchoGuard fields when updateConfig receives partial or undefined values', () => {
    const guard = new EchoGuard({ mode: 'speakers', bargeInRms: 3400, hangoverMs: 380 });
    guard.updateConfig({ mode: 'headphones', bargeInRms: undefined });
    expect(guard.getConfig()).toEqual({ mode: 'headphones', bargeInRms: 3400, hangoverMs: 380 });

    guard.updateConfig({ mode: undefined, bargeInRms: 4800 });
    expect(guard.getConfig()).toEqual({ mode: 'headphones', bargeInRms: 4800, hangoverMs: 380 });
  });
});
