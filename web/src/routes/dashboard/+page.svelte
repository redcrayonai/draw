<script lang="ts">
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { authenticatedHref } from '$lib/session';
  import { stdbState, myBoards, identityHex, myArchitectureHistories, architectureVersions, myAgentLinks, myAgentGrants, boardSlugs, myActivity } from '$lib/stdb';
  import { myWorkspaces, boardPermissions, workspaceMembers, workspaceTeams } from '$lib/workspaces';
  import { Identity } from 'spacetimedb';
  import { callReducer } from '$lib/reducer';
  import { createBoard } from '$lib/create-board';
  import { newShareToken } from '$shared/share-link';
  import { session, signIn } from '$lib/session';
  import { config } from '$lib/config';
  import {
    accessFacets,
    ago,
    appHref,
    canvasHref,
    cardState,
    filterBoards,
    grantedAgents,
    linkedAgents,
    plural,
    sortBoards,
    type Sort,
  } from '$lib/boards';
  import { filterFeed } from '$lib/activity';
  import BoardCard from '$lib/components/BoardCard.svelte';
  import BoardTile from '$lib/components/BoardTile.svelte';
  import { boardTags, folderTags, tagCounts, myFolders, boardFolders, folderGrants, folderTeamGrants, folderPath, boardsIn, folderCounts, withBranches, audienceChange, changeLines, canAddTo, placedIn, withoutAdmins, tilesOf, FOLDER_DEPTH } from '$lib/folders';
  import FolderHeader from '$lib/components/FolderHeader.svelte';
  import TagPill from '$lib/components/TagPill.svelte';
  import TagChip from '$lib/components/TagChip.svelte';
  import SearchBar from '$lib/components/SearchBar.svelte';
  import Segmented from '$lib/components/Segmented.svelte';
  import ActivityList from '$lib/components/ActivityList.svelte';
  import NewBoardDialog from '$lib/components/NewBoardDialog.svelte';
  import Button from '$lib/components/Button.svelte';
  import ArchitectureHistories from '$lib/components/ArchitectureHistories.svelte';

  // the workspace a page shows comes from its link (?workspace=)
  const chosen = $derived(page.url.searchParams.get('workspace') ?? '');
  const SORTS = ['recent', 'name'] as const;

  let query = $state('');
  let facet = $state('all');
  let sort = $state<Sort>('recent');
  let creating = $state(false);
  let created = $state<{ name: string; boardId: bigint } | null>(null);

  const scopedBoards = $derived(chosen ? $myBoards.filter(board => ($boardPermissions.get(board.boardId)?.workspaceId ?? 0n).toString() === chosen) : $myBoards);
  const workspace = $derived($myWorkspaces.find(workspace => workspace.id.toString() === chosen));
  // ?folder= names a folder of this workspace; one not in my_folders (deleted, no access) shows the top level
  const visible = $derived(new Set($myFolders.map(f => f.id)));
  const folder = $derived(workspace && $myFolders.find(f => f.workspaceId === workspace.id && f.id.toString() === page.url.searchParams.get('folder')));
  const path = $derived(folder ? folderPath($myFolders, folder.id) : []);
  const placed = (boardId: bigint) => placedIn($boardFolders, visible, boardId);
  const workspaceOf = (boardId: bigint) => $boardPermissions.get(boardId)?.workspaceId ?? 0n;
  // a workspace page lists one level: its folders first, then the boards filed there; All boards stays one flat list
  const listed = $derived(workspace ? boardsIn(scopedBoards, $boardFolders, visible, workspaceOf, workspace.id, folder?.id ?? 0n) : scopedBoards);
  const subfolders = $derived(workspace ? $myFolders.filter(f => f.workspaceId === workspace.id && (folder ? f.parentId === folder.id : !visible.has(f.parentId))).sort((a, b) => a.name.localeCompare(b.name)) : []);
  const versionByBoard = $derived(new Map($architectureVersions.map((v) => [v.boardId, v])));
  const inFolder = $derived(folderCounts(tilesOf(scopedBoards, versionByBoard), $boardFolders, visible, $myFolders));
  const folderHref = (id: bigint) => appHref(`/dashboard?workspace=${chosen}&folder=${id}`);
  // a search looks through the shown folder and every folder below it, as it did before folders
  const pool = $derived(!workspace || !query.trim() ? listed : folder ? scopedBoards.filter(b => folderPath($myFolders, placed(b.boardId)).some(f => f.id === folder.id)) : scopedBoards);
  const canFolder = $derived(!!workspace && canAddTo(folder, workspace.role) && path.length < FOLDER_DEPTH);
  const canBoard = $derived(folder ? canAddTo(folder, workspace?.role ?? '') : true);
  let tagFilter = $state('');
  $effect.pre(() => { tagFilter = page.url.searchParams.get('tag') ?? ''; });
  const tagList = $derived(tagCounts(listed, $boardTags));
  // a tag that left the list stops filtering, so no board stays hidden behind a pill that is gone
  const activeTag = $derived(tagList.some(t => t.tag === tagFilter) ? tagFilter : '');
  const shown = $derived(sortBoards(filterBoards(pool, query, facet), sort).filter(b => !activeTag || ($boardTags.get(b.boardId) ?? []).includes(activeTag)));
  const suggestions = $derived([...new Set([...$boardTags.values(), ...$folderTags.values()].flat())].sort());
  const gallery = $derived(withBranches(shown, versionByBoard));
  // the count counts tiles: a branch folded onto its base is a line, not a board of its own
  const tileCount = $derived(tilesOf(listed, versionByBoard).length);
  const facets = $derived(accessFacets(tilesOf(listed, versionByBoard), []));
  const filtered = $derived(query.trim() || shown.length !== listed.length ? ` · ${gallery.tiles.length} shown` : '');
  const scope = $derived(chosen === '0' ? 'outside every workspace' : workspace ? `in ${workspace.name}` : '');
  // sessions an agent checkpointed in the last hour, newest first; the minute tick ages them on a quiet tab
  let now = $state(Date.now());
  $effect(() => {
    const t = setInterval(() => (now = Date.now()), 60_000);
    return () => clearInterval(t);
  });
  const sessions = $derived(scopedBoards
    .filter((b) => cardState(b) === 'session' && now - b.sessionUpdatedAt.toDate().getTime() < 3_600_000)
    .sort((a, b) => Number(b.sessionUpdatedAt.microsSinceUnixEpoch - a.sessionUpdatedAt.microsSinceUnixEpoch))
    .slice(0, 3));
  let selected = $state<bigint | null>(null);
  // a different account closes the details; the first identity arriving after a click does not
  let selectedFor = '';
  $effect.pre(() => {
    const id = $identityHex;
    if (selectedFor && id !== selectedFor) selected = null;
    selectedFor = id;
  });
  const selectedBoard = $derived(selected === null ? undefined : scopedBoards.find((b) => b.boardId === selected));
  const names = $derived(new Map($myBoards.map((b) => [b.boardId.toString(), b.name])));
  // the live feed, narrowed to the boards this page shows
  const scopedIds = $derived(new Set(scopedBoards.map((b) => b.boardId.toString())));
  const activity = $derived(filterFeed($myActivity, (e) => scopedIds.has(e.boardId)));
  const gated = $derived($session.status === 'signed-out' && !!config.accounts);
  const destinationWorkspace = $derived($myWorkspaces.find(workspace => workspace.id.toString() === chosen && workspace.role !== 'guest')
    ?? $myWorkspaces.find(workspace => workspace.personal)
    ?? $myWorkspaces.find(workspace => workspace.role !== 'guest'));
  const createDestination = $derived(destinationWorkspace ? `workspace:${destinationWorkspace.id}` : '');
  const agents = $derived(linkedAgents($myAgentLinks, $identityHex).map((l) => l.agent.toHexString()));

  // The new card is highlighted for 6 s, then the class goes and the CSS transition fades it.
  // Keyed on the id (a bigint compares by value), so stats updates do not restart the timer.
  const newId = $derived(created?.boardId);
  // its link id arrives with its my_boards row; open the canvas once it has
  const newSlug = $derived(newId === undefined ? undefined : $boardSlugs.get(newId));
  let lit = $state(false);
  $effect(() => {
    if (newId === undefined || !newSlug) return;
    lit = true;
    location.assign(authenticatedHref(canvasHref(newSlug)));
    const t = setTimeout(() => (lit = false), 6000);
    return () => clearTimeout(t);
  });

  // per-account state: drop it the moment the identity changes (sign-out or a
  // direct account A -> B switch keeps this page mounted)
  $effect.pre(() => {
    void $identityHex;
    created = null;
    creating = false;
  });

  async function create(name: string, orgId: string) {
    const identity = $identityHex;
    const boardId = folder ? await createBoard(name, '', undefined, folder.id)
      : orgId.startsWith('workspace:')
      ? await createBoard(name, '', BigInt(orgId.slice(10)))
      : await createBoard(name, orgId);
    if ($identityHex !== identity) return;
    created = { name, boardId };
    creating = false;
  }

  const share = (boardId: bigint, orgId: string, on: boolean) =>
    callReducer((c) =>
      on ? c.reducers.shareBoardWithTeam({ boardId, orgId }) : c.reducers.unshareBoardFromTeam({ boardId, orgId })
    );

  const setLink = (boardId: bigint, mode: 'view' | 'edit' | null) =>
    callReducer((c) =>
      mode === null ? c.reducers.stopLinkShare({ boardId }) : c.reducers.setLinkShare({ boardId, mode, token: newShareToken() })
    );
  const audience = (boardId: bigint, to: bigint) => {
    const id = workspaceOf(boardId);
    const members = $workspaceMembers.filter(m => m.workspaceId === id);
    // an owner or admin keeps every board, so their folder grants never gain or lose anything
    const keys = audienceChange(placed(boardId), to, $myFolders, withoutAdmins($folderGrants, members), $folderTeamGrants);
    return changeLines(keys, members, $workspaceTeams.filter(t => t.workspaceId === id), $myWorkspaces.find(w => w.id === id)?.name ?? 'the workspace');
  };
  const shareWithAgent = (boardId: bigint, agentHex: string, on: boolean) => {
    const agent = new Identity(agentHex);
    return callReducer((c) =>
      on ? c.reducers.grantAgentBoard({ boardId, agent }) : c.reducers.revokeAgentBoard({ boardId, agent })
    );
  };
</script>

<svelte:head><title>Boards · Draw</title></svelte:head>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape' && selected !== null && !(e.target instanceof HTMLInputElement)) selected = null; }} />

<div class="page" class:inspecting={selectedBoard}>
  <section class="content">
    <FolderHeader
      {workspace}
      {path}
      count={`${plural(tileCount, 'board')}${subfolders.length ? ` · ${plural(subfolders.length, 'folder')}` : scope && !folder ? ` ${scope}` : ''}${filtered}`}
      {canBoard}
      {canFolder}
      disabled={$stdbState.status !== 'live'}
      onnewboard={() => (creating = true)}
      oncreatefolder={(name) => callReducer((c) => c.reducers.createFolder({ workspaceId: workspace!.id, parentId: folder?.id ?? 0n, name }))}
      tags={folder ? $folderTags.get(folder.id) ?? [] : []}
      {suggestions}
      onrename={(name) => callReducer((c) => c.reducers.renameFolder({ folderId: folder!.id, name }))}
      ondelete={async () => {
        const parent = path.at(-2);
        await callReducer((c) => c.reducers.deleteFolder({ folderId: folder!.id }));
        await goto(parent ? folderHref(parent.id) : appHref(`/dashboard?workspace=${chosen}`));
      }}
      ontags={(tags) => callReducer((c) => c.reducers.setFolderTags({ folderId: folder!.id, tags }))}
    >
      {#snippet tools()}
        <SearchBar value={query} oninput={(v) => (query = v)} />
        <Segmented label="Sort" options={SORTS} value={sort} onchange={(v) => (sort = v)} />
      {/snippet}
    </FolderHeader>

    {#if creating}
      <NewBoardDialog teams={[]} workspaces={folder ? [workspace!] : $myWorkspaces} destination={createDestination} {create} onclose={() => (creating = false)} />
    {/if}
    {#if created}
      <div class="notice created" role="status">Created {created.name}.{#if newSlug} <a href={authenticatedHref(canvasHref(newSlug))}>Open in canvas</a>{/if}</div>
    {/if}

    {#if gated}
      <div class="state">
        <p>Sign in to see your boards.</p>
        <Button variant="primary" onclick={() => signIn()}>sign in</Button>
      </div>
    {:else if $stdbState.status === 'error'}
      <div class="alert failed">
        <p role="alert">{$stdbState.error}</p>
        <Button onclick={() => location.reload()}>reload</Button>
      </div>
    {:else if $stdbState.status !== 'live' && $myBoards.length === 0}
      <p class="quiet" role="status">{$stdbState.status === 'reconnecting' ? 'Connection lost. Retrying…' : 'Connecting…'}</p>
      <div class="gallery" aria-hidden="true">
        {#each [0, 1, 2, 3] as i (i)}
          <div class="skel-tile"><span class="skel thumb"></span><span class="skel title"></span><span class="skel line"></span></div>
        {/each}
      </div>
    {:else}
      {#if $stdbState.status === 'reconnecting'}
        <div class="notice" role="status">Connection lost. Showing the last boards received; retrying…</div>
      {/if}
      {#if $myArchitectureHistories.length}
        <ArchitectureHistories
          histories={$myArchitectureHistories}
          versions={$architectureVersions}
          slugs={$boardSlugs}
          disabled={$stdbState.status !== 'live'}
          ondelete={(historyId) => callReducer((c) => c.reducers.deleteArchitectureHistory({ historyId }))}
        />
      {/if}
      <div class="facets" role="group" aria-label="Show">
        {#each facets as f (f.key)}
          <TagChip label={f.label} count={f.count} active={facet === f.key} onclick={() => (facet = f.key)} />
        {/each}
        {#if tagList.length}
          <span class="divider" aria-hidden="true"></span>
          {#each tagList as t (t.tag)}
            <TagPill tag={t.tag} count={t.count} active={activeTag === t.tag} onclick={() => (tagFilter = activeTag === t.tag ? '' : t.tag)} />
          {/each}
        {/if}
      </div>
      {#if sessions.length}
        <section class="sessions" aria-labelledby="sessions-label">
          <h2 id="sessions-label">Agent sessions</h2>
          <ul>
            {#each sessions as b (b.boardId)}
              {@const slug = $boardSlugs.get(b.boardId)}
              <li>
                <span class="pulse" aria-hidden="true"></span>
                {#if slug}<a href={authenticatedHref(canvasHref(slug))}>{b.name}</a>{:else}<span class="pending">{b.name}</span>{/if}
                <span class="num">{b.sessionCheckpoint ? `checkpoint ${b.sessionCheckpoint}` : 'no checkpoint yet'} · {ago(b.sessionUpdatedAt.toDate())}</span>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
      <div class="gallery">
        {#each subfolders as f (f.id)}
          <a class="folder-tile" href={folderHref(f.id)}>
            <span class="thumb"><svg width="40" height="40" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="0.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5h4l1.5 1.5h5.5v7h-11z" /></svg></span>
            <span class="meta"><span class="name">{f.name}</span><span class="stats num">folder · {plural(inFolder.get(f.id) ?? 0, 'board')}</span></span>
          </a>
        {/each}
        {#each gallery.tiles as b (b.boardId)}
          <BoardTile
            board={b}
            slug={$boardSlugs.get(b.boardId)}
            version={versionByBoard.get(b.boardId)}
            selected={b.boardId === selected}
            highlight={lit && b.boardId === newId}
            tags={$boardTags.get(b.boardId)}
            branches={gallery.branches.get(b.boardId)}
            slugOf={(id) => $boardSlugs.get(id)}
            onselect={() => (selected = selected === b.boardId ? null : b.boardId)}
          />
        {:else}
          <div class="state">
            {#if pool.length === 0}
              <p>{folder ? 'No boards in this folder yet.' : subfolders.length ? 'No boards outside the folders yet.' : 'No boards yet.'}</p>
              {#if canBoard}<Button variant="primary" disabled={$stdbState.status !== 'live'} onclick={() => (creating = true)}>new board</Button>{/if}
            {:else if query.trim()}
              <p>No boards match “{query.trim()}”.</p>
              <Button variant="ghost" onclick={() => (query = '')}>clear search</Button>
            {:else}
              <p>No boards match this filter.</p>
              <Button variant="ghost" onclick={() => { facet = 'all'; tagFilter = ''; }}>show all</Button>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </section>

  {#if !gated}
    <aside class="inspector" aria-label={selectedBoard ? `${selectedBoard.name} details` : 'Activity'}>
      {#if selectedBoard}
        {@const b = selectedBoard}
        {#key b.boardId}
          <BoardCard
            board={b}
            permission={$boardPermissions.get(b.boardId)}
            workspaces={$myWorkspaces}
            slug={$boardSlugs.get(b.boardId)}
            version={versionByBoard.get(b.boardId)}
            teams={[]}
            disabled={$stdbState.status !== 'live'}
            onclose={() => (selected = null)}
            onrename={(name) => callReducer((c) => c.reducers.renameBoard({ boardId: b.boardId, name }))}
            ondelete={() => callReducer((c) => c.reducers.deleteBoard({ boardId: b.boardId }))}
            onshare={(orgId, on) => share(b.boardId, orgId, on)}
            onlink={(mode) => setLink(b.boardId, mode)}
            {agents}
            granted={grantedAgents($myAgentGrants, b.boardId)}
            onagent={(agent, on) => shareWithAgent(b.boardId, agent, on)}
            tags={$boardTags.get(b.boardId) ?? []}
            suggestions={suggestions.filter(s => !($boardTags.get(b.boardId) ?? []).includes(s))}
            ontags={(tags) => callReducer((c) => c.reducers.setBoardTags({ boardId: b.boardId, tags }))}
            folders={$myFolders.filter(f => f.workspaceId === workspaceOf(b.boardId))}
            folderId={placed(b.boardId)}
            change={(to) => audience(b.boardId, to)}
            onmove={(folderId) => callReducer((c) => c.reducers.moveBoardToFolder({ boardId: b.boardId, folderId }))}
            root={$myWorkspaces.find(w => w.id === workspaceOf(b.boardId))?.role !== 'guest'}
          />
        {/key}
      {:else}
        <section class="activity">
          <h2>Activity</h2>
          <ActivityList result={activity} {names} slugs={$boardSlugs} me={$identityHex} />
        </section>
      {/if}
    </aside>
  {/if}
</div>

<style>
  .page { display: grid; grid-template-columns: minmax(0, 1fr) 340px; min-height: 100vh; }
  .content { min-width: 0; padding: 24px 28px 40px; }
  .facets { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 16px; }
  .divider { width: 1px; height: 18px; background: var(--rc-divider); margin: 0 4px; }
  .sessions { margin-bottom: 16px; }
  .sessions h2 { font: 600 13px/1 var(--rc-sans); color: var(--rc-ink); margin: 0 0 8px; }
  .sessions ul { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 8px; list-style: none; margin: 0; padding: 0; }
  .sessions li { display: flex; align-items: center; gap: 10px; min-width: 0; min-height: 44px; padding: 0 14px;
    border: 1px solid var(--rc-divider); border-radius: var(--rc-r-md); background: var(--rc-card); font: 400 12px/1.3 var(--rc-sans); color: var(--rc-muted); }
  .sessions li a, .sessions .pending { font: 600 13px/1.3 var(--rc-sans); color: var(--rc-ink); text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sessions li a:hover { text-decoration: underline; }
  .sessions .num { margin-left: auto; flex: none; }
  /* agent presence: the canvas uses the focal accent for it */
  .pulse { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--rc-accent); box-shadow: 0 0 0 4px var(--rc-accent-soft); }
  .gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 14px; }
  .gallery > .state { grid-column: 1 / -1; }
  /* a folder tile wears BoardTile's frame */
  .folder-tile { display: flex; flex-direction: column; min-width: 0; border: 1px solid var(--rc-divider); border-radius: var(--rc-r-lg);
    background: var(--rc-card); overflow: hidden; text-decoration: none; transition: border-color var(--rc-dur) var(--rc-ease); }
  .folder-tile:hover { border-color: var(--rc-border); }
  .folder-tile .thumb { display: grid; place-items: center; height: 128px; border-bottom: 1px solid var(--rc-divider); color: var(--rc-faint);
    background: var(--rc-paper) radial-gradient(circle, color-mix(in srgb, var(--rc-ink) 9%, transparent) 1px, transparent 1.3px) 0 0 / 12px 12px; }
  .folder-tile .meta { display: flex; flex-direction: column; gap: 4px; padding: 10px 14px 12px; }
  .folder-tile .name { font: 600 13px/1.3 var(--rc-sans); color: var(--rc-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .folder-tile .stats { font: 400 12px/1.3 var(--rc-sans); color: var(--rc-muted); }
  .inspector { position: sticky; top: 0; height: 100vh; overflow-y: auto; border-left: 1px solid var(--rc-divider); background: var(--rc-page); }
  .activity { padding: 18px; }
  .activity h2 { font: 600 13px/1 var(--rc-sans); color: var(--rc-ink); margin: 0 0 8px; }
  .state { display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: center; justify-content: space-between;
    border: 1px solid var(--rc-border); border-radius: var(--rc-r-lg); background: var(--rc-card); padding: 16px 20px; }
  .state p { margin: 0; font: 400 13px/1.5 var(--rc-sans); color: var(--rc-ink); }
  .failed { display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: center; justify-content: space-between; padding: 12px 16px; }
  .failed p { margin: 0; }
  .notice { font: 400 13px/1.5 var(--rc-sans); color: var(--rc-ink); border: 1px solid var(--rc-border); background: var(--rc-card);
    border-radius: var(--rc-r-md); padding: 10px 12px; margin-bottom: 16px; }
  .notice.created { border-color: var(--rc-sel); background: var(--rc-sel-soft); }
  .quiet { font: 400 13px/1.5 var(--rc-sans); color: var(--rc-muted); margin: 0 0 12px; }
  .skel-tile { display: flex; flex-direction: column; gap: 12px; border: 1px solid var(--rc-divider); border-radius: var(--rc-r-lg);
    background: var(--rc-card); padding: 0 0 16px; overflow: hidden; }
  .skel.thumb { height: 128px; border-radius: 0; }
  .skel.title { width: 55%; height: 12px; margin: 0 14px; }
  .skel.line { width: 35%; margin: 0 14px; }
  @media (max-width: 1180px) {
    .page { grid-template-columns: minmax(0, 1fr); }
    .inspector { position: static; height: auto; border-left: 0; border-top: 1px solid var(--rc-divider); }
    /* a chosen board's details slide over the gallery instead of landing below it */
    .inspecting .inspector { position: fixed; z-index: 25; top: 0; right: 0; bottom: 0; width: min(380px, 100vw); height: auto;
      border-left: 1px solid var(--rc-divider); box-shadow: var(--rc-shadow); }
  }
  @media (max-width: 600px) {
    .content { padding: 20px 16px 32px; }
  }
</style>
