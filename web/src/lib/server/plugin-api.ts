// The explicit server interface available to plugin parts; keep generated registries out of this graph.
export { json } from '@sveltejs/kit';
export { env } from '$env/dynamic/private';
export { bearer, fail, notConfigured } from './http';
export { callAs, procedureAs, sqlAs, DbError } from './board-db';
export { log } from './log';
export { boardHref } from '$shared/board-link';
/** The canvas origin and home database for `boardHref`, resolved as the dashboard's own links are (lib/config.ts, canvasHref in lib/boards.ts). */
export const canvasTarget = (): { app: string; home: string | undefined } => ({
  app: import.meta.env.VITE_CANVAS_URL || 'http://localhost:5173',
  home: import.meta.env.VITE_SPACETIME_DB,
});

export type PluginRequest = { request: Request; url: URL; path: string[] };
export type ServerPart = {
  configured?: () => boolean;
  handle?: (event: PluginRequest) => Promise<Response>;
};
