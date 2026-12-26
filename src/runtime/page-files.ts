import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** Whether an `If-None-Match` header names this tag. A proxy that compresses the file marks the tag weak (`W/`). */
export function namesTag(header: string | undefined, tag: string): boolean {
  return Boolean(header?.split(',').some(item => item.trim() === '*' || item.trim().replace(/^W\//, '') === tag));
}

/**
 * The page's own files: the same for everyone and nothing private in them. The browser may keep a copy but asks every
 * time (`no-cache`) and gets 304 while the file is unchanged, so a deploy shows at once.
 */
export async function sendPageFile(request: FastifyRequest, reply: FastifyReply, type: string, file: URL): Promise<FastifyReply> {
  const content = await readFile(file);
  const tag = `"${createHash('sha256').update(content).digest('base64url').slice(0, 27)}"`;
  reply.header('cache-control', 'no-cache').header('etag', tag);
  if (namesTag(request.headers['if-none-match'], tag)) return reply.code(304).send();
  return reply.type(type).send(content);
}
