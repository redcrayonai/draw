import type { ArchitectureHistory as HistoryRow, ArchitectureVersion as VersionRow } from '../module_bindings/types';

export type ArchitectureHistory = Pick<HistoryRow, 'id' | 'name' | 'repository' | 'refsJson' | 'status' | 'error'>;
// baseBoardId is optional: rows cached before branches lack it
export type ArchitectureVersion = Pick<VersionRow, 'boardId' | 'historyId' | 'index' | 'assertionMode' | 'ref' | 'sha' | 'status'> & Partial<Pick<VersionRow, 'baseBoardId'>>;
export type PinnedRef = { ref: string; sha: string };
