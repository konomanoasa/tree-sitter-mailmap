import assert from "node:assert/strict";
import { test } from "node:test";
import { issues, owners } from "./support/cst.js";
import { parse } from "./support/parser.js";

test("mailmap: missing commit addresses follow trailing layout at every line boundary", () => {
  const prefixes = [
    { prefix: "Name \t\r", expectedFields: [["canonical_name", "name", 0, 4]] },
    {
      prefix: "<new> \t\r",
      expectedFields: [["canonical_email", "email", 0, 5]],
    },
    {
      prefix: "<new> Old \t\r",
      expectedFields: [
        ["canonical_email", "email", 0, 5],
        ["commit_name", "name", 6, 9],
      ],
    },
  ];
  const endings = [
    { ending: "", outcome: "incomplete_syntax", issueOffsetBytes: 0 },
    { ending: "\nNext <ok>", outcome: "invalid_syntax", issueOffsetBytes: -1 },
    { ending: "\r\nNext <ok>", outcome: "invalid_syntax", issueOffsetBytes: 0 },
    { ending: "\0tail", outcome: "invalid_syntax", issueOffsetBytes: 0 },
  ];
  for (const { prefix, expectedFields } of prefixes) {
    for (const { ending, outcome, issueOffsetBytes } of endings) {
      const source = prefix + ending;
      const context = JSON.stringify(source);
      const nodes = parse(source);
      const position = Buffer.byteLength(prefix) + issueOffsetBytes;
      assert.deepEqual(
        issues(nodes),
        [[outcome, "missing_commit_email", position, position]],
        context,
      );
      assert.deepEqual(owners(nodes), ["mapping"], context);
      assert.deepEqual(
        nodes
          .filter(
            ({ parent, field }) => parent === 1 && field && field !== "issue",
          )
          .map(({ field, kind, start, end }) => [field, kind, start, end]),
        expectedFields,
        context,
      );
      assert.equal(
        nodes.find(({ kind }) => kind === "syntax_issue").field,
        "issue",
        context,
      );
    }
  }
});
