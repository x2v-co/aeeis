import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/runtime/http.js';
import { namesTag } from '../src/runtime/page-files.js';
import { FileRunRepository } from '../src/runtime/repository.js';

describe('page files', () => {
  it('are kept by the browser and checked each time; answers with data are never kept', async () => {
    const repository = new FileRunRepository(await mkdtemp(join(tmpdir(), 'aeeis-page-files-'))); await repository.init();
    const app = buildApp({ repository });
    try {
      for (const url of ['/', '/style.css', '/theme.css', '/team', '/team/app.js']) {
        const first = await app.inject({ url }), etag = first.headers.etag as string;
        expect(first.statusCode).toBe(200);
        expect(first.headers['cache-control']).toBe('no-cache');
        expect(first.body.length).toBeGreaterThan(100);
        // A proxy that compresses the file marks the tag weak.
        for (const tag of [etag, `W/${etag}`, `"other", W/${etag}`]) {
          const again = await app.inject({ url, headers: { 'if-none-match': tag } });
          expect(again.statusCode).toBe(304);
          expect(again.body).toBe('');
          expect(again.headers.etag).toBe(etag);
        }
        expect((await app.inject({ url, headers: { 'if-none-match': '"older"' } })).body).toBe(first.body);
      }
      const data = await app.inject({ url: '/api/tools' });
      expect(data.headers['cache-control']).toBe('no-store');
      expect(data.headers.etag).toBeUndefined();
    } finally { await app.close(); await repository.close(); }
  });

  it('compares tags whole', () => {
    expect(namesTag(undefined, '"a"')).toBe(false);
    expect(namesTag('"ab"', '"a"')).toBe(false);
    expect(namesTag('*', '"a"')).toBe(true);
  });
});
