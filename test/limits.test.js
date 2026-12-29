import assert from "node:assert/strict";
import { test } from "node:test";
import { issues, leaves } from "./support/cst.js";
import { parse } from "./support/parser.js";

test("mailmap: long lines and the last mapping are never truncated", () => {
  const addressLength = 70_000;
  const source = `N <${"x".repeat(addressLength)}>\nLast <ok>`;
  const nodes = parse(source);
  assert.deepEqual(issues(nodes), []);
  assert.equal(nodes.filter(({ kind }) => kind === "mapping").length, 2);
  assert.ok(
    leaves(source, nodes).some(
      ([kind, text]) => kind === "name_text" && text === "Last",
    ),
  );
});
