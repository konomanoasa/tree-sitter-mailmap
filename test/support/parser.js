import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import { buildParser, createTreeSitter } from "../../scripts/tree-sitter.js";
import { parseCst } from "./cst.js";

export function applyEdits(source, edits) {
  let bytes = Buffer.from(source);
  for (const edit of edits) {
    const { byte, deleteBytes, insert } = edit;
    const description = JSON.stringify(edit);
    assert.ok(
      Number.isSafeInteger(byte) && byte >= 0,
      `invalid byte offset: ${description}`,
    );
    assert.ok(
      Number.isSafeInteger(deleteBytes) && deleteBytes >= 0,
      `invalid deletion length: ${description}`,
    );
    assert.equal(typeof insert, "string", `invalid insertion: ${description}`);
    assert.ok(
      byte <= bytes.length && deleteBytes <= bytes.length - byte,
      `edit exceeds ${bytes.length} source bytes: ${description}`,
    );
    bytes = Buffer.concat([
      bytes.subarray(0, byte),
      Buffer.from(insert),
      bytes.subarray(byte + deleteBytes),
    ]);
  }
  return bytes;
}

function formatEdit({ byte, deleteBytes, insert }) {
  return `${byte} ${deleteBytes} ${insert}`;
}

let runner;
let library;
after(() => runner?.close());

const commandTimeoutMs = 30_000;
const cstOutputLimitBytes = 64 * 1024 * 1024;

function runParserCommand(args) {
  const result = runner.run(args, {
    timeout: commandTimeoutMs,
    maxBuffer: cstOutputLimitBytes,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}

export function parse(source, edits = []) {
  runner ??= createTreeSitter();
  library ??= buildParser(runner);
  const path = join(runner.directory, "input.mailmap");
  const bytes = applyEdits(source, edits);
  writeFileSync(path, source);
  const result = runParserCommand([
    "parse",
    "--config-path",
    runner.configPath,
    "--lib-path",
    library,
    "--lang-name",
    "mailmap",
    "--encoding",
    "utf8",
    "--cst",
    path,
    ...(edits.length ? ["--edits", ...edits.map(formatEdit)] : []),
  ]);
  return parseCst(result.stdout, bytes);
}

export function assertIncrementalEqualsFresh(initial, edits, source) {
  try {
    const incremental = parse(initial, edits);
    assert.deepEqual(incremental, parse(source));
    return incremental;
  } catch (error) {
    if (error instanceof Error)
      error.message += `\n${JSON.stringify({ initial, edits, source })}`;
    throw error;
  }
}
