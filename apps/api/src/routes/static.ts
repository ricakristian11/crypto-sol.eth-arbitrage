/**
 * Dashboard static files (SECURITY §3.10): root pinned to the resolved WEB_DIST, explicit routes only
 * (`wildcard: false`), dotfiles ignored, SPA fallback that serves `index.html` for GET paths outside
 * `/api` and `/ws` without a file extension. No route ever builds a path from request input.
 */
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { promises as fs } from 'node:fs';

export const STATIC_MAX_AGE_MS = 60_000;

export async function registerStatic(app: FastifyInstance, root: string): Promise<void> {
  const stat = await fs.stat(root).catch(() => null);
  if (stat === null || !stat.isDirectory()) {
    throw new Error(`WEB_DIST '${root}' is not a directory`);
  }
  await app.register(fastifyStatic, {
    root,
    prefix: '/',
    wildcard: false,
    index: ['index.html'],
    dotfiles: 'ignore',
    serveDotFiles: false,
    maxAge: STATIC_MAX_AGE_MS,
    etag: true,
    lastModified: true,
  });
}

/** True for a request the SPA router should handle (the API's 404 handler serves index.html). */
export function isSpaPath(request: FastifyRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const pathname = request.url.split('?')[0] ?? '';
  if (pathname.startsWith('/api') || pathname.startsWith('/ws')) return false;
  const last = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (last.includes('.')) return false;
  return true;
}

export function sendIndex(reply: FastifyReply): FastifyReply {
  return reply.type('text/html; charset=utf-8').sendFile('index.html');
}
