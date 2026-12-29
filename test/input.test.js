import assert from "node:assert/strict";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-mailmap";
import Parser from "tree-sitter";
import { issues, leaves, owners } from "./support/cst.js";
import {
  applyEdits,
  assertIncrementalEqualsFresh,
  parse,
} from "./support/parser.js";

test("mailmap: invalid UTF-8 runs are grouped within each textual owner", () => {
  const invalidBytes = Buffer.from([255, 128, 254]);
  const contexts = [
    ["name", "N", " <a>"],
    ["email", "N <", ">"],
    ["comment", "#", ""],
    ["ignored_suffix", "\0", ""],
    ["ignored_suffix", "N <a> ", ""],
  ];
  for (const [owner, prefix, suffix] of contexts) {
    const source = Buffer.concat([
      Buffer.from(prefix),
      invalidBytes,
      Buffer.from(suffix),
    ]);
    const start = Buffer.byteLength(prefix);
    const nodes = parse(source);
    assert.deepEqual(issues(nodes), [
      [
        "invalid_syntax",
        "invalid_encoding",
        start,
        start + invalidBytes.length,
      ],
    ]);
    assert.deepEqual(owners(nodes), [owner]);
  }
});

function terminals(node) {
  return node.childCount
    ? node.children.flatMap(terminals)
    : [[node.type, node.startIndex, node.endIndex]];
}

for (const { name, source, expected } of [
  {
    name: "one comment body",
    source: "#a日本😀éz\n",
    expected: [
      ["comment_marker", 0, 1],
      ["comment_text", 1, 8],
      ["line_ending", 8, 9],
    ],
  },
  {
    name: "a name, address and ignored suffix",
    source: "😀 a😀 <b😀\ud83d>\ud83d😀",
    expected: [
      ["name_text", 0, 6],
      ["email_open", 7, 8],
      ["email_text", 8, 11],
      ["invalid_encoding", 11, 12],
      ["email_close", 12, 13],
      ["invalid_encoding", 13, 14],
      ["ignored_text", 14, 16],
    ],
  },
]) {
  for (const bufferSize of [2, 3]) {
    test(`mailmap: UTF-16 input with bufferSize ${bufferSize} preserves ${name}`, () => {
      const parser = new Parser();
      parser.setLanguage(language);
      const { rootNode } = parser.parse(source, null, { bufferSize });
      assert.equal(rootNode.hasError, false);
      assert.deepEqual(terminals(rootNode), expected);
    });
  }
}

test("mailmap: ignored tails exclude surrounding layout but retain NUL suffix bytes", () => {
  for (const prefix of ["N <old>", "N <new> <old>"]) {
    for (const ending of ["", "\n", "\r\n", "# note", "\0 \t\r"]) {
      const source = `${prefix} \t tail \t middle \t\r${ending}`;
      const nodes = parse(source);
      assert.deepEqual(issues(nodes), []);
      assert.equal(nodes[1].end, Buffer.byteLength(source));
      assert.deepEqual(
        leaves(source, nodes).filter(([kind]) => kind === "ignored_text"),
        [
          [
            "ignored_text",
            ending === "# note"
              ? "tail \t middle \t\r# note"
              : "tail \t middle",
          ],
          ...(ending.startsWith("\0") ? [["ignored_text", ending]] : []),
        ],
      );
    }
  }
});

test("mailmap: byte-only names retain their roles with optional separators", () => {
  const cases = [
    [
      Buffer.from([255]),
      [
        ["invalid_syntax", "invalid_encoding", 0, 1],
        ["incomplete_syntax", "missing_commit_email", 1, 1],
      ],
      ["name", "mapping"],
      [["canonical_name", 0, 1]],
      [],
    ],
    [
      Buffer.from([32, 9, 255, 32, 13, 10]),
      [
        ["invalid_syntax", "invalid_encoding", 2, 3],
        ["invalid_syntax", "missing_commit_email", 4, 4],
      ],
      ["name", "mapping"],
      [["canonical_name", 2, 3]],
      [],
    ],
    [
      Buffer.from([255, ...Buffer.from(" <old>")]),
      [["invalid_syntax", "invalid_encoding", 0, 1]],
      ["name"],
      [["canonical_name", 0, 1]],
      [],
    ],
    [
      Buffer.from([255, ...Buffer.from("<old>")]),
      [["invalid_syntax", "invalid_encoding", 0, 1]],
      ["name"],
      [["canonical_name", 0, 1]],
      [],
    ],
    [
      Buffer.from([78, 255, ...Buffer.from("<old>")]),
      [["invalid_syntax", "invalid_encoding", 1, 2]],
      ["name"],
      [["canonical_name", 0, 2]],
      [["name_text", "N"]],
    ],
    [
      Buffer.from([...Buffer.from("<new> "), 255, ...Buffer.from("<old>")]),
      [["invalid_syntax", "invalid_encoding", 6, 7]],
      ["name"],
      [["commit_name", 6, 7]],
      [],
    ],
    [
      Buffer.from([...Buffer.from("<new> "), 255, ...Buffer.from(" <old>")]),
      [["invalid_syntax", "invalid_encoding", 6, 7]],
      ["name"],
      [["commit_name", 6, 7]],
      [],
    ],
  ];
  for (const [
    source,
    expected,
    expectedOwners,
    expectedNames,
    expectedText,
  ] of cases) {
    const context = source.toString("hex");
    const nodes = parse(source);
    assert.equal(nodes[1].kind, "mapping", context);
    assert.deepEqual(issues(nodes), expected, context);
    assert.deepEqual(owners(nodes), expectedOwners, context);
    assert.deepEqual(
      nodes
        .filter(({ kind }) => kind === "name")
        .map(({ field, start, end }) => [field, start, end]),
      expectedNames,
      context,
    );
    assert.deepEqual(
      leaves(source, nodes).filter(([kind]) => kind === "name_text"),
      expectedText,
      context,
    );
    for (const node of nodes.filter(({ kind }) => kind === "syntax_issue"))
      assert.equal(node.field, "issue", context);
  }
});

test("mailmap: repairing a byte-only name and completing its address preserve issue positions", () => {
  const source = Buffer.from([255, 32, 9]);
  assert.deepEqual(issues(parse(source)), [
    ["invalid_syntax", "invalid_encoding", 0, 1],
    ["incomplete_syntax", "missing_commit_email", 3, 3],
  ]);
  const steps = [
    {
      edit: { byte: 0, deleteBytes: 1, insert: "N" },
      expected: [["incomplete_syntax", "missing_commit_email", 3, 3]],
    },
    {
      edit: { byte: 3, deleteBytes: 0, insert: "#c" },
      expected: [["incomplete_syntax", "missing_commit_email", 5, 5]],
    },
    { edit: { byte: 3, deleteBytes: 0, insert: "<old>" }, expected: [] },
    {
      edit: { byte: 3, deleteBytes: 5, insert: "  " },
      expected: [["incomplete_syntax", "missing_commit_email", 7, 7]],
    },
    {
      edit: { byte: 5, deleteBytes: 2, insert: "" },
      expected: [["incomplete_syntax", "missing_commit_email", 5, 5]],
    },
  ];
  const edits = [];
  for (const { edit, expected } of steps) {
    edits.push(edit);
    const actual = assertIncrementalEqualsFresh(
      source,
      edits,
      applyEdits(source, edits),
    );
    assert.deepEqual(issues(actual), expected);
    assert.deepEqual(
      owners(actual),
      expected.map(() => "mapping"),
    );
  }
});
