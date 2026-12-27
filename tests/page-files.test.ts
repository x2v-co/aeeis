import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/runtime/http.js';
import { namesTag, PAGE_FILES, withFreshAddresses } from '../src/runtime/page-files.js';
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

  it('have an address that changes with their content on every page', async () => {
    const repository = new FileRunRepository(await mkdtemp(join(tmpdir(), 'aeeis-page-files-'))); await repository.init();
    const app = buildApp({ repository });
    const print = async (path: string) => createHash('sha256').update(await readFile(PAGE_FILES[path]!)).digest('base64url').slice(0, 27);
    try {
      const pages: Record<string, string[]> = {
        '/': ['/theme.css', '/style.css'], '/runs/run_1': ['/theme.css', '/style.css'], '/threads/thread_1': ['/theme.css', '/style.css'],
        '/team': ['/theme.css', '/team/styles.css', '/team/app.js'], '/team/': ['/team/app.js'], '/team/index.html': ['/team/app.js'],
        '/privacy': ['/theme.css', '/privacy.css'],
      };
      for (const [url, files] of Object.entries(pages)) {
        const page = await app.inject({ url }); expect(page.statusCode, url).toBe(200);
        for (const file of files) {
          const address = `${file}?v=${await print(file)}`;
          expect(page.body, url).toContain(`="${address}"`);
          expect((await app.inject({ url: address })).body).toBe(await readFile(PAGE_FILES[file]!, 'utf8'));
        }
        // A new script or style added to a page without an entry in PAGE_FILES would go stale after a deploy. app.js is built.
        const plain = [...page.body.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="(\/[^"]+\.(?:js|css))"/g)].map(match => match[1]);
        expect(plain.filter(path => path !== '/app.js'), url).toEqual([]);
      }
    } finally { await app.close(); await repository.close(); }
  });

  it('leaves other links as they are', async () => {
    const html = '<a href="/privacy">x</a><script src="https://cdn.example/theme.css"></script><link href="/icons/a.png">';
    expect(await withFreshAddresses(html)).toBe(html);
  });

  it('compares tags whole', () => {
    expect(namesTag(undefined, '"a"')).toBe(false);
    expect(namesTag('"ab"', '"a"')).toBe(false);
    expect(namesTag('*', '"a"')).toBe(true);
  });
});
