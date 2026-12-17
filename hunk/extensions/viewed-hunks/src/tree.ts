import type { ExtensionDiffFile } from "hunkdiff/extension";
import type { ParsedHunk } from "./hunks.ts";

type File = Pick<ExtensionDiffFile, "id" | "path" | "stats">;
type Hunk = Pick<ParsedHunk, "key" | "line">;

interface Progress {
  viewed: number;
  total: number;
}

interface FileNode extends Progress {
  kind: "file";
  name: string;
  file: File;
  hunks: readonly Hunk[];
}

interface Folder extends Progress {
  kind: "folder";
  path: string;
  children: Map<string, Folder>;
  entries: (Folder | FileNode)[];
}

function folder(path: string): Folder {
  return { kind: "folder", path, children: new Map(), entries: [], viewed: 0, total: 0 };
}

/** Group in first-seen order, including files outside the current presentation scope. */
export function reviewTree(
  files: readonly File[],
  hunksByFileId: ReadonlyMap<string, readonly Hunk[]>,
  isViewed: (key: string) => boolean,
) {
  const root = folder("");
  for (const file of files) {
    const hunks = hunksByFileId.get(file.id) ?? [];
    const viewed = hunks.filter((hunk) => isViewed(hunk.key)).length;
    const parts = file.path.split("/");
    const name = parts.pop() ?? file.path;
    let parent = root;
    for (const part of parts) {
      let child = parent.children.get(part);
      if (!child) {
        child = folder(`${parent.path}${part}/`);
        parent.children.set(part, child);
        parent.entries.push(child);
      }

      child.viewed += viewed;
      child.total += hunks.length;
      parent = child;
    }

    parent.entries.push({ kind: "file", name, file, hunks, viewed, total: hunks.length });
    root.viewed += viewed;
    root.total += hunks.length;
  }

  return root;
}

type TreeRow = { depth: number } & (
  | ({ kind: "folder"; name: string; path: string; expanded: boolean } & Progress)
  | (FileNode & { expanded: boolean })
  | { kind: "hunk"; fileId: string; hunkIndex: number; hunk: Hunk }
);

export function treeRows(root: Folder, showHunks: boolean, collapsed: ReadonlySet<string>) {
  const rows: TreeRow[] = [];
  const fileRows = new Map<string, number>();

  function visit(parent: Folder, depth: number) {
    for (const entry of parent.entries) {
      if (entry.kind === "folder") {
        // A chain of single directories costs only one row and one level of indentation.
        let dir = entry;
        while (dir.entries.length === 1 && dir.entries[0]?.kind === "folder") {
          dir = dir.entries[0];
        }

        const { path, viewed, total } = dir;
        const name = path.slice(parent.path.length);
        const expanded = !collapsed.has(path);
        rows.push({ kind: "folder", name, path, depth, expanded, viewed, total });
        if (expanded) visit(dir, depth + 1);
        continue;
      }

      const fileId = entry.file.id;
      const expanded = showHunks && entry.total > 0;
      fileRows.set(fileId, rows.length);
      rows.push({ ...entry, depth, expanded });
      if (!expanded) continue;

      for (const [hunkIndex, hunk] of entry.hunks.entries()) {
        rows.push({ kind: "hunk", depth: depth + 1, fileId, hunkIndex, hunk });
      }
    }
  }

  visit(root, 0);

  function rowFor(fileId: string | null, hunkIndex: number | null) {
    if (fileId === null) return -1;
    const index = fileRows.get(fileId);
    if (index === undefined) return -1;

    const file = rows[index];
    if (file?.kind !== "file" || !file.expanded || hunkIndex === null) return index;

    // All hunks, including hidden ones, follow their file in canonical order.
    return file.hunks[hunkIndex] ? index + 1 + hunkIndex : index;
  }

  return { rows, rowFor };
}
