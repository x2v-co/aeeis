import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** Whether an `If-None-Match` header names this tag. A proxy that compresses the file marks the tag weak (`W/`). */
export function namesTag(header: string | undefined, tag: string): boolean {
  return Boolean(header?.split(',').some(item => item.trim() === '*' || item.trim().replace(/^W\//, '') === tag));
}

/** The scripts and styles the pages load, by address. */
export const PAGE_FILES: Record<string, URL> = {
  '/app.js': new URL('../../dist/ui/app.js', import.meta.url),
  '/style.css': new URL('../../public/style.css', import.meta.url),
  '/theme.css': new URL('../../public/theme.css', import.meta.url),
  '/privacy.css': new URL('../../public/privacy.css', import.meta.url),
  '/team/app.js': new URL('../../public/team/app.js', import.meta.url),
  '/team/styles.css': new URL('../../public/team/styles.css', import.meta.url),
};

function fingerprint(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('base64url').slice(0, 27);
}

/**
 * Gives every script and style a page loads an address that changes with its content (`/app.js?v=…`). `no-cache` alone is
 * not enough: a CDN in front may rewrite it for these files (Cloudflare does, to 4 hours), and a browser would then run
 * the old script after a deploy. The page itself is always asked for again, so it names the new address at once.
 */
export async function withFreshAddresses(html: string): Promise<string> {
  const versions = new Map<string, string>();
  await Promise.all(Object.entries(PAGE_FILES).filter(([path]) => html.includes(`="${path}"`)).map(async ([path, file]) => {
    // Not built yet (a test run without `npm run build`): the plain address still says what is missing.
    const content = await readFile(file).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (content) versions.set(path, fingerprint(content));
  }));
  return html.replace(/\b(href|src)="(\/[\w/.-]+)"/g, (whole, name: string, path: string) => versions.has(path) ? `${name}="${path}?v=${versions.get(path)}"` : whole);
}

/** An HTML page of ours, from `public/`, naming the current scripts and styles. */
export async function pageHtml(file: 'index.html' | 'team/index.html'): Promise<string> {
  return withFreshAddresses(await readFile(new URL(`../../public/${file}`, import.meta.url), 'utf8'));
}

/**
 * The page's own files: the same for everyone and nothing private in them. The browser may keep a copy but asks every
 * time (`no-cache`) and gets 304 while the file is unchanged, so a deploy shows at once.
 */
export async function sendPageFile(request: FastifyRequest, reply: FastifyReply, type: string, content: Buffer | string): Promise<FastifyReply> {
  const tag = `"${fingerprint(content)}"`;
  reply.header('cache-control', 'no-cache').header('etag', tag);
  if (namesTag(request.headers['if-none-match'], tag)) return reply.code(304).send();
  return reply.type(type).send(content);
}
