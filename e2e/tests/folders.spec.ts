import { test, expect } from '../fixtures';

// A folder shares every board inside it, and the member's open dashboard follows each change without a reload.
test('a shared folder gives a member its boards live, and moving a board out takes them away', async ({ account, stack }) => {
  test.setTimeout(150_000);
  const dashboard = await stack.startDashboard();
  const ownerToken = stack.accountToken();
  const owner = await account(ownerToken);
  const member = await account();
  const errors: string[] = [];
  owner.on('pageerror', error => errors.push(error.message));
  member.on('pageerror', error => errors.push(error.message));

  await owner.goto(`${dashboard}/workspaces/new`);
  await expect(owner.getByLabel('New workspace name')).toBeEnabled();
  await owner.getByLabel('New workspace name').fill('Folder Journey');
  await owner.getByRole('button', { name: 'create workspace', exact: true }).click();
  await expect(owner.getByText('Workspace created.', { exact: false })).toBeVisible();
  // a name no other spec uses: specs share one stack, and workspaces.spec.ts looks its workspace up by name
  const workspace = (await stack.sql("SELECT * FROM workspace WHERE name = 'Folder Journey'"))[0];
  await owner.goto(`${dashboard}/workspaces/members?workspace=${workspace.id}`);
  await owner.getByRole('tab', { name: /^Invitations/ }).click();
  await owner.getByRole('button', { name: 'create invitation', exact: true }).click();
  const invitation = await owner.getByLabel('Invitation link').inputValue();
  await member.goto(invitation);
  await expect(member.getByText('Invitation accepted.', { exact: false })).toBeVisible();

  // Payments › Checkout, with a board inside, tagged pci
  const page = (folder?: string) => `${dashboard}/dashboard?workspace=${workspace.id}${folder ? `&folder=${folder}` : ''}`;
  const newFolder = async (name: string) => {
    await owner.getByRole('button', { name: 'new', exact: true }).click();
    await owner.getByRole('button', { name: 'folder', exact: true }).click();
    await owner.getByLabel('Folder name', { exact: true }).fill(name);
    await owner.getByRole('button', { name: 'create folder', exact: true }).click();
    await expect.poll(async () => (await stack.sql(`SELECT * FROM folder WHERE name = '${name}' AND workspace_id = ${workspace.id}`)).length).toBe(1);
    return String((await stack.sql(`SELECT * FROM folder WHERE name = '${name}' AND workspace_id = ${workspace.id}`))[0].id);
  };
  await owner.goto(page());
  const payments = await newFolder('Payments');
  await owner.goto(page(payments));
  const checkout = await newFolder('Checkout');
  await owner.goto(page(checkout));
  await owner.getByRole('button', { name: 'new', exact: true }).click();
  await owner.getByRole('button', { name: 'board', exact: true }).click();
  await owner.getByLabel('Name', { exact: true }).fill('card-vault');
  await owner.getByRole('button', { name: 'create', exact: true }).click();
  await owner.waitForURL(url => url.hash.startsWith('#b='));
  await owner.goto(page(checkout));
  await owner.getByRole('button', { name: 'Details for card-vault', exact: true }).click();
  const card = owner.getByTestId('board-card');
  await expect(card).toContainText('Payments / Checkout');
  await card.getByRole('button', { name: 'Add tag' }).click();
  await card.getByLabel('Tag name').fill('pci');
  await card.getByRole('form', { name: 'Add tag' }).getByRole('button', { name: 'add', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Remove tag pci' })).toBeVisible();

  // The member is in the workspace but not in the folder. A board every member sees at the workspace root
  // shows their list has loaded before the absence of card-vault means anything.
  await stack.callReducer(ownerToken, 'create_workspace_board', [workspace.id, 'roadmap', 'folders-roadmap']);
  const roadmap = (await stack.sql("SELECT * FROM board WHERE name = 'roadmap'"))[0];
  await stack.callReducer(ownerToken, 'set_workspace_board_access', [roadmap.id, 'viewer']);
  await member.goto(`${dashboard}/dashboard`);
  const workspaces = member.getByRole('navigation', { name: 'Workspaces' });
  await workspaces.getByRole('button', { name: /Folder Journey/ }).click();
  await expect(member.getByRole('button', { name: 'Details for roadmap', exact: true })).toBeVisible();
  const tile = member.getByRole('button', { name: 'Details for card-vault', exact: true });
  await expect(tile).toHaveCount(0);
  await expect(workspaces.getByRole('link', { name: /^Payments/ })).toHaveCount(0);

  // Owner shares Payments with the member as viewer, from the folder page's share dialog.
  await owner.goto(page(payments));
  // the creator's own manager grant shares nothing an owner does not already have
  await expect(owner.getByText(/Shared through/)).toHaveCount(0);
  const share = owner.getByRole('button', { name: 'share folder', exact: true });
  await share.click();
  const dialog = owner.getByRole('dialog', { name: 'Share Payments' });
  // both accounts are named Test account; the owner's row has no control (owners manage every folder)
  await dialog.getByRole('combobox', { name: 'Folder role for Test account', exact: true }).selectOption('viewer');
  await expect(owner.getByText('Shared through Payments: 1 person can view')).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(share).toBeFocused();

  // Live on the member's open page: the tree, the board and its pill.
  await expect(workspaces.getByRole('link', { name: /^Payments/ })).toBeVisible();
  await expect(workspaces.getByRole('link', { name: /^Checkout/ })).toBeVisible();
  await expect(tile).toBeVisible();
  await expect(member.getByRole('article').filter({ has: tile }).getByText('pci', { exact: true })).toBeVisible();
  await member.getByRole('button', { name: 'Details for card-vault', exact: true }).click();
  await expect(member.getByTestId('board-card')).toContainText('Also shared through folder Payments: 1 person can view');

  // Owner moves the board to the workspace root after reading who loses access; it leaves the member's page.
  await owner.goto(page(checkout));
  await owner.getByRole('button', { name: 'Details for card-vault', exact: true }).click();
  await card.getByRole('button', { name: 'move to folder', exact: true }).click();
  await card.getByRole('radio', { name: 'Workspace root' }).check();
  // the member alone: the owner keeps every board, so a second "Test account" here would be the owner
  await expect(card.getByRole('status')).toHaveText('Loses access: Test account');
  await card.getByRole('button', { name: 'move', exact: true }).click();
  await expect(tile).toHaveCount(0);
  await expect(member.getByTestId('board-card')).toHaveCount(0);

  // Deleting Checkout keeps the board.
  await owner.goto(page(checkout));
  await owner.getByRole('button', { name: 'folder actions', exact: true }).click();
  await owner.getByRole('button', { name: 'delete', exact: true }).click();
  await owner.getByLabel('Folder name to confirm deletion').fill('Checkout');
  await owner.getByRole('button', { name: 'delete folder', exact: true }).click();
  await owner.waitForURL(url => url.searchParams.get('folder') === payments);
  await owner.goto(page());
  await expect(owner.getByRole('button', { name: 'Details for card-vault', exact: true })).toBeVisible();
  await expect(owner.getByRole('link', { name: /^Checkout/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

