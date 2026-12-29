import assert from "node:assert/strict";

function lineOffsets(bytes) {
  const offsets = [0];
  const newlineByte = 0x0a;
  for (const [index, byte] of bytes.entries()) {
    if (byte === newlineByte) offsets.push(index + 1);
  }
  return offsets;
}

function* cstRows(output) {
  for (const line of output.split("\n")) {
    const match = /^([0-9]+:[0-9]+) +- +([0-9]+:[0-9]+)( +)([^\n]*)$/.exec(
      line,
    );
    if (!match) continue;
    const [, start, end, padding, label] = match;
    const recovery = label.startsWith("•");
    const content = recovery ? label.slice(1) : label;
    if (content.startsWith("`")) continue;
    const width = line.indexOf("-") - 1;
    const depth =
      padding.length - Math.max(0, width - end.length) + Number(recovery);
    yield { start, end, depth, content, line, recovery };
  }
}

export function parseCst(cst, source) {
  const bytes = Buffer.from(source);
  const offsets = lineOffsets(bytes);
  const nodes = [];
  const ancestors = [];
  const rootIndentWidth = 3;
  const nodeIndentWidth = 2;
  for (const row of cstRows(cst)) {
    const { start, end, content, depth } = row;
    assert.ok(!row.recovery, cst);
    const label =
      /^(?:([a-z_0-9]+): )?([a-z_0-9]+|ERROR|MISSING|"(?:[^"\\]|\\.)*")/.exec(
        content,
      );
    if (!label) continue;
    const level = (depth - rootIndentWidth) / nodeIndentWidth;
    assert.ok(Number.isInteger(level) && level >= 0, row.line);
    const [, field, kind] = label;
    while (ancestors.at(-1)?.depth >= depth) ancestors.pop();
    const parent = ancestors.at(-1)?.index ?? null;
    const [startRow, startColumn] = start.split(":").map(Number);
    const [endRow, endColumn] = end.split(":").map(Number);
    ancestors.push({ depth, index: nodes.length });
    const named = !kind.startsWith('"');
    nodes.push({
      kind: named ? kind : JSON.parse(kind),
      field: field ?? null,
      parent,
      start: offsets[startRow] + startColumn,
      end: offsets[endRow] + endColumn,
    });
  }
  assert.equal(nodes[0]?.kind, "document", cst);
  assert.equal(nodes[0].end, bytes.length, cst);
  assert.ok(
    !nodes.some(({ kind }) => kind === "ERROR" || kind === "MISSING"),
    cst,
  );
  return nodes;
}

export function issues(nodes) {
  return nodes.flatMap((node, index) => {
    if (node.kind !== "syntax_issue") return [];
    const outcome = nodes[index + 1];
    const reason = nodes[index + 2];
    assert.ok(outcome && reason, "missing issue outcome or reason");
    assert.equal(node.field, "issue");
    assert.ok(["invalid_syntax", "incomplete_syntax"].includes(outcome.kind));
    assert.equal(outcome.parent, index);
    assert.equal(reason.parent, index + 1);
    assert.deepEqual(
      [outcome.start, outcome.end, reason.start, reason.end],
      [node.start, node.end, node.start, node.end],
    );
    return [[outcome.kind, reason.kind, node.start, node.end]];
  });
}

export function owners(nodes) {
  return nodes
    .filter(({ kind }) => kind === "syntax_issue")
    .map(({ parent }) => nodes[parent].kind);
}

export function leaves(source, nodes) {
  const bytes = Buffer.from(source);
  const parents = new Set(nodes.map(({ parent }) => parent));
  return nodes.flatMap((node, index) =>
    parents.has(index)
      ? []
      : [[node.kind, bytes.subarray(node.start, node.end).toString()]],
  );
}
