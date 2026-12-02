---
title: Find and manage your boards
description: Use the dashboard sidebar, board gallery and details panel.
---

The dashboard groups your boards by workspace. The sidebar holds workspace
settings, agent setup and account settings.

![The dashboard shows a workspace sidebar, board gallery and the selected board's access controls](../../assets/dashboard-gallery.png)

The current dashboard with local sample boards. Select a tile to inspect its
details; click the board's name to open its canvas.

## Find a board

- **All boards** shows the boards you can access across workspaces.
- Expand a workspace in the sidebar, then choose **All boards** to limit the gallery to that workspace.
- Folders appear under the workspace in the sidebar. Choose one to see its boards and the folders inside it.
- **Outside workspaces** appears when you have boards without a workspace.
- Search by board name, use the access filters, or sort by **recent** or **name**.
- Choose a tag beside the filters to show only the boards with that tag. Choose it again to show all.

**Agent sessions** shows up to three session boards updated within the last
hour. Use the checkpoint number and timestamp to judge recency.

To create a board, choose **new board**, enter its name and choose its owner.
After creating it, use **Open in canvas** to start drawing.

## Organize boards in folders

A folder holds boards and other folders, up to five levels deep. A workspace holds at most 100 folders.

- To create a folder, choose **new**, then **folder**. Inside a folder, **new** also creates a board there.
- On a folder page, **folder actions** has **rename**, **move folder** and **delete**. Your folder role decides which appear.
- Deleting a folder never deletes a board. Its boards and folders move up one level, and access given through the folder ends.
- To file a board, select its tile, then choose **move to folder** in its details panel.

Before you confirm a move, the dialog says what changes. **Gains access** and
**Loses access** name who can open the board after the move and who no longer
can. **Stronger access** and **Weaker access** name who keeps access with a
different role. A folder above that you cannot see may share the board too; the
dialog names it as "anyone with access to a folder above". A snapshot of an
imported history moves with its whole history and its branches.

Choose **share folder** to give everyone in the workspace, a team or a person a
role on the folder. The role reaches every board and folder inside it.
[Workspaces and access](/capabilities/workspaces/) explains folder roles.

Tags help you find boards; they grant no access. Board editors add tags in the
board's details panel, and folder editors add them on the folder page.

## Open board details

Click the tile's illustration to open its details panel. **Open in canvas**
opens the board. Your access determines which management controls appear.

- Use **rename** or **delete** to manage the selected board. Deletion requires typing its name.
- Expand **share with a link** to enable, copy or revoke a board link.
- For a workspace board, expand **Access** to manage workspace, team and individual grants. It also shows what the board's folder shares.
- Within access controls, use **Invite someone to this board** for a board invitation, or **Move board** to change its workspace.

Moving a board resets incompatible access grants and requires confirmation. Inspect access
after the move. [Workspaces and access](/capabilities/workspaces/) explains the roles.

Use the canvas **Share** menu to choose whether a link includes **Code** or
**Threats**. [Boards and sharing](/capabilities/boards/#sharing) explains those choices.

## Find the right settings

Expand a workspace and its **Settings** group:

| Control | Where it takes you |
|---|---|
| Members & access | Members, Teams and Invitations tabs for a shared workspace |
| Service accounts & keys | Automation accounts and keys, for workspace owners and admins |
| General | Workspace name, type and your role |

The **+** beside **Workspaces** creates a workspace. Personal workspaces do not
show shared membership controls.

At the bottom of the sidebar, **Connect an agent** opens the agent setup guide.
**Account settings** holds appearance, linked agents, sign-out and the **Code**
section. Code snippet storage remains off by default; see
[Your data and code consent](/data-and-consent/).

On a narrow screen, choose **Open navigation** to show the sidebar.
