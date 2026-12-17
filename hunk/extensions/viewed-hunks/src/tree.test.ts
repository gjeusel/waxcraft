import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewTree, treeRows } from "./tree.ts";

const files = ["src/api/routes.ts", "src/logo.png", "tests/unit/api/routes.ts", "README.md"].map(
  (path, index) => ({ id: String(index), path, stats: { additions: 2, deletions: 1 } }),
);
const hunks = new Map([
  [
    "0",
    [
      { key: "a", line: 12 },
      { key: "b", line: 38 },
    ],
  ],
  ["2", [{ key: "c", line: 7 }]],
  ["3", [{ key: "d", line: 1 }]],
]);
const tree = reviewTree(files, hunks, (key) => key === "a" || key === "c");

test("the tree groups repeated names by path and counts viewed hunks, not files", () => {
  const { rows } = treeRows(tree, false, new Set());

  assert.deepEqual([tree.viewed, tree.total], [2, 4]);
  assert.deepEqual(
    rows.map((row) => row.kind !== "hunk" && [row.depth, row.name, row.viewed, row.total]),
    [
      [0, "src/", 1, 2],
      [1, "api/", 1, 2],
      [2, "routes.ts", 1, 2],
      [1, "logo.png", 0, 0],
      [0, "tests/unit/api/", 1, 1],
      [1, "routes.ts", 1, 1],
      [0, "README.md", 0, 1],
    ],
  );
});

test("all files stay expanded and selection moves between their canonical hunk rows", () => {
  const { rows, rowFor } = treeRows(tree, true, new Set());

  assert.deepEqual(
    rows.filter((row) => row.kind === "hunk"),
    [
      { kind: "hunk", depth: 3, fileId: "0", hunkIndex: 0, hunk: { key: "a", line: 12 } },
      { kind: "hunk", depth: 3, fileId: "0", hunkIndex: 1, hunk: { key: "b", line: 38 } },
      { kind: "hunk", depth: 2, fileId: "2", hunkIndex: 0, hunk: { key: "c", line: 7 } },
      { kind: "hunk", depth: 1, fileId: "3", hunkIndex: 0, hunk: { key: "d", line: 1 } },
    ],
  );
  assert.equal(rowFor("0", 1), 4);
  assert.equal(rowFor("2", 0), 8);
  assert.equal(rowFor("3", 0), 10);
  assert.equal(rowFor("0", 0), 3);
  assert.equal(rowFor("0", 2), 2);
});

test("a collapsed folder keeps its progress; hiding details selects the file instead", () => {
  const { rows, rowFor } = treeRows(tree, false, new Set(["src/"]));
  const selectedRow = rowFor("2", 0);
  assert.equal(rowFor("0", 0), -1);

  assert.deepEqual(rows[0], {
    kind: "folder",
    name: "src/",
    path: "src/",
    depth: 0,
    expanded: false,
    viewed: 1,
    total: 2,
  });
  assert.equal(rows.length, 4);
  assert.equal(selectedRow, 2);
  assert.equal(rows[selectedRow]?.kind, "file");
});

test("files without hunks stay selectable without an empty expansion", () => {
  const { rows, rowFor } = treeRows(tree, true, new Set());
  const row = rows[rowFor("1", null)];

  assert.ok(row?.kind === "file");
  assert.equal(row.name, "logo.png");
  assert.equal(row.expanded, false);
});
