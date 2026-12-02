// Import-order trap: plugin web parts are loaded by the registry that `stdb` imports, so this file and `stdb`
// form a cycle. It is safe only while nothing here or in a plugin's web part calls a `stdb` export at module top level.
import type { Component } from 'svelte';
import type { DbConnection } from '../module_bindings';

export { authenticatedHref } from './session';
export { ago, canvasHref, idTail, appHref } from './boards';
export { offered, pluginCatalog, pluginOn, workspacePlugins } from './plugins';
export { apiToken } from './stdb';
export { myWorkspaces } from './workspaces';
export { default as Button } from './components/Button.svelte';
export { writable } from 'svelte/store';
export type { DbConnection } from '../module_bindings';
export type { MyBoardVersion, MyGithubInstall, MyGithubRepo } from '../module_bindings/types';

export type BoardPanelProps = { boardId: bigint; workspaceId: bigint; canEdit: boolean; disabled: boolean };
export type WorkspacePanelProps = { workspaceId: bigint; canManage: boolean; disabled: boolean };
export type WebPart = {
  WorkspacePanel?: Component<WorkspacePanelProps>;
  BoardPanel?: Component<BoardPanelProps>;
  attach?: (conn: DbConnection, stale: () => boolean) => void;
  reset?: () => void;
};
