import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-mailmap";
import Parser from "tree-sitter";
import { root } from "../scripts/tree-sitter.js";
import { issues, leaves, owners, parseCst } from "./support/cst.js";
import { parse } from "./support/parser.js";

function parseCorpus(text) {
  const sections = text.split("==================\n");
  assert.equal(sections.shift(), "", "corpus must begin with a header");
  assert.equal(sections.length % 2, 0, "corpus headers must be paired");
  const cases = [];
  for (let index = 0; index < sections.length; index += 2) {
    const [name, ...attributes] = sections[index].trimEnd().split("\n");
    assert.ok(name, "corpus case must have a name");
    for (const attribute of attributes) {
      assert.ok(
        attribute === ":cst" || attribute === ":error",
        `unsupported corpus attribute: ${attribute}`,
      );
    }
    const body = sections[index + 1];
    const end = body.lastIndexOf("\n---\n");
    assert.notEqual(end, -1, `${name}: missing output separator`);
    const input = body.slice(0, end);
    const source = input.endsWith("\r") ? input.slice(0, -1) : input;
    cases.push({ name, source });
  }
  return cases;
}

const corpusDirectory = join(root, "test/corpus");
for (const file of readdirSync(corpusDirectory).sort()) {
  assert.ok(file.endsWith(".txt"), `unexpected corpus entry: ${file}`);
  const entries = parseCorpus(
    readFileSync(join(corpusDirectory, file), "utf8"),
  );
  for (const { name, source } of entries) {
    test(`mailmap: corpus source coverage issue structure and fresh determinism: ${file}: ${name}`, () => {
      const tree = parse(source);
      if (issues(tree).length === 0) {
        const bytes = Buffer.from(source);
        const parents = new Set(tree.map(({ parent }) => parent));
        const terminal = tree.filter((_, index) => !parents.has(index));
        let end = source.startsWith("\uFEFF") ? 3 : 0;
        for (const node of terminal) {
          assert.ok(node.start >= end);
          assert.match(
            bytes.subarray(end, node.start).toString(),
            /^[ \t\r]*$/,
          );
          end = node.end;
        }
        assert.match(bytes.subarray(end).toString(), /^[ \t\r]*$/);
      }
      for (const node of tree.filter(({ kind }) => kind === "syntax_issue")) {
        assert.equal(node.field, "issue");
      }
      assert.deepEqual(parse(source), tree);
    });
  }
}

test("mailmap: corpus inputs retain BOM NUL whitespace and line endings", () => {
  const text = [
    "==================\nEmpty\n==================\n\n---\n(document)\n\n",
    "==================\nLayout\n:cst\n==================\n",
    "\uFEFF \t\v\f\r\n---\na text\n\n\n---\nignored output\n\n",
    "==================\nNUL\n:cst\n==================\n",
    "\0=\0\n---\nignored output\n\n",
    "==================\nFinal CR\n:cst\n==================\n",
    "a text\r\r\n---\nignored output\n",
  ].join("");
  assert.deepEqual(parseCorpus(text), [
    { name: "Empty", source: "" },
    { name: "Layout", source: "\uFEFF \t\v\f\r\n---\na text\n\n" },
    { name: "NUL", source: "\0=\0" },
    { name: "Final CR", source: "a text\r" },
  ]);
});

test("mailmap: corpus input reader rejects unsupported conditions and framing", () => {
  for (const text of [
    "not a corpus file",
    "==================\nUnclosed header\n",
    "==================\nSkipped\n:skip\n==================\na text\n---\n",
    "==================\nNo separator\n==================\na text\n",
  ]) {
    assert.throws(() => parseCorpus(text), { code: "ERR_ASSERTION" }, text);
  }
});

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

test("mailmap: CST helpers preserve fields, hierarchy and UTF-8 ranges across CRLF", () => {
  const source = "名 <a>\r\n# b";
  const text = [
    "0:0 - 1:3   document",
    "0:0 - 1:0     mapping",
    "0:0 - 0:3       canonical_name: name",
    "0:0 - 0:3         name_text `名`",
    "0:4 - 0:7       commit_email: email",
    "0:4 - 0:5         opening: email_open `<`",
    "0:5 - 0:6         email_text `a`",
    "0:6 - 0:7         closing: email_close `>`",
    "0:7 - 1:0       line_ending",
    "0:7 - 0:9         `\\r\\n`",
    "1:0 - 1:3     comment",
    "1:0 - 1:1       comment_marker `#`",
    "1:1 - 1:3       comment_text ` b`",
  ].join("\n");
  const nodes = parseCst(text, source);
  assert.deepEqual(nodes, [
    { kind: "document", field: null, start: 0, end: 12, parent: null },
    { kind: "mapping", field: null, start: 0, end: 9, parent: 0 },
    { kind: "name", field: "canonical_name", start: 0, end: 3, parent: 1 },
    { kind: "name_text", field: null, start: 0, end: 3, parent: 2 },
    { kind: "email", field: "commit_email", start: 4, end: 7, parent: 1 },
    { kind: "email_open", field: "opening", start: 4, end: 5, parent: 4 },
    { kind: "email_text", field: null, start: 5, end: 6, parent: 4 },
    { kind: "email_close", field: "closing", start: 6, end: 7, parent: 4 },
    { kind: "line_ending", field: null, start: 7, end: 9, parent: 1 },
    { kind: "comment", field: null, start: 9, end: 12, parent: 0 },
    { kind: "comment_marker", field: null, start: 9, end: 10, parent: 9 },
    { kind: "comment_text", field: null, start: 10, end: 12, parent: 9 },
  ]);
  assert.deepEqual(leaves(source, nodes), [
    ["name_text", "名"],
    ["email_open", "<"],
    ["email_text", "a"],
    ["email_close", ">"],
    ["line_ending", "\r\n"],
    ["comment_marker", "#"],
    ["comment_text", " b"],
  ]);
});

test("mailmap: CST helpers reject truncated roots and native recovery nodes", () => {
  assert.throws(() => parseCst("0:0 - 0:1   document", "é"));
  for (const kind of ["ERROR", "MISSING"]) {
    const text = `0:0 - 0:1   document\n0:0 - 0:1     ${kind}`;
    assert.throws(() => parseCst(text, "a"));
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
