import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { workspacePath, utf8Page, fileScript } from '../src/files.mjs';

// Execute the actual generated Node body against a bounded in-memory fs seam.
// No /workspace mount, Host task-file write, shell or model is required.
function runReadProgram(bytes, args) {
  const script = fileScript('read', { path: 'page.txt', offset: 0, maxBytes: 8192, ...args });
  const body = script.slice(script.indexOf('\n') + 1, script.lastIndexOf('\nDSH_REVIEW_NODE'));
  const stats = { isFile: () => true, isSymbolicLink: () => false, nlink: 1, size: bytes.length };
  let output, bytesRead = 0;
  const fs = {
    constants: fsConstants,
    realpathSync(p) {
      if (p === '/workspace' || p === '/proc/self/fd/10') return '/workspace';
      if (p === '/proc/self/fd/11' || p === '/proc/self/fd/10/page.txt') return '/workspace/page.txt';
      throw Error('unexpected fake path');
    },
    openSync: p => p === '/workspace' ? 10 : 11,
    lstatSync: () => stats, fstatSync: () => stats, closeSync() {},
    readSync(fd, buffer, bufferOffset, length, offset) {
      assert.equal(fd, 11);
      const count = offset >= bytes.length ? 0 : bytes.copy(buffer, bufferOffset, offset, Math.min(bytes.length, offset + length));
      bytesRead += count;
      return count;
    },
  };
  runInNewContext(body, { Buffer, TextDecoder, process: { cwd: () => '/workspace' }, require: name => {
    if (name === 'node:fs') return fs;
    if (name === 'node:path') return path;
    throw Error('unexpected generated dependency');
  }, console: { log: value => { output = JSON.parse(value); } } });
  return { ...output, actualBytesRead: bytesRead };
}

test('Review2 F7 generated read program returns complete UTF-8 page boundaries', () => {
  const bytes = Buffer.from('漢字漢字');
  const page = runReadProgram(bytes, { offset: 0, maxBytes: 4 });
  assert.ok(!page.text.includes('\uFFFD'), `corrupt page: ${JSON.stringify(page.text)}`);
  assert.equal(page.text, '漢');
  assert.equal(page.nextOffset, 3);
});

test('UTF-8 pages reconstruct exact bytes across CJK emoji BOM and combining characters', () => {
  const source = '\uFEFFLatin€漢💩e\u0301\uFFFD終';
  for (const maxBytes of [4, 5, 6, 7, 8, 8192]) {
    const bytes = Buffer.from(source);
    let offset = 0, text = '';
    do {
      const page = runReadProgram(bytes, { offset, maxBytes });
      assert.equal(page.offset, offset);
      assert.equal(page.encoding, 'utf-8');
      assert.ok(page.actualBytesRead <= maxBytes);
      assert.ok(page.nextOffset > offset);
      assert.equal(page.nextOffset - offset, Buffer.byteLength(page.text));
      text += page.text; offset = page.nextOffset;
      if (!page.truncated) break;
    } while (true);
    assert.equal(text, source);
    assert.equal(offset, bytes.length);
  }
});

test('UTF-8 read rejects nonboundary offsets, undersized pages, invalid binary and truncated EOF', () => {
  const bytes = Buffer.from('漢€💩');
  for (const offset of [1, 2, 4, 5, 7, 8, 9]) assert.throws(() => runReadProgram(bytes, { offset, maxBytes: 8192 }), /UTF8_OFFSET_NOT_BOUNDARY/);
  for (const [text, maxBytes] of [['漢', 1], ['€', 2], ['💩', 3]]) assert.throws(() => runReadProgram(Buffer.from(text), { maxBytes }), /UTF8_PAGE_TOO_SMALL/);
  for (const invalid of [[0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x82]]) {
    assert.throws(() => runReadProgram(Buffer.from(invalid), {}), /UTF8_UNSUPPORTED_ENCODING/);
  }
  assert.throws(() => utf8Page(Buffer.alloc(0), 0, 10), /FILE_CHANGED_DURING_READ/);
});

test('UTF-8 read enforces the 8192 byte budget and never returns an empty truncated page', () => {
  const source = '漢'.repeat(6000), bytes = Buffer.from(source);
  let offset = 0, text = '';
  while (offset < bytes.length) {
    const page = runReadProgram(bytes, { offset, maxBytes: 8192 });
    assert.ok(page.actualBytesRead <= 8192);
    assert.ok(page.text.length > 0);
    assert.ok(page.nextOffset > offset);
    text += page.text; offset = page.nextOffset;
  }
  assert.equal(text, source);
  for (const empty of [runReadProgram(Buffer.alloc(0), {}), runReadProgram(bytes, { offset: bytes.length }), runReadProgram(bytes, { offset: bytes.length + 10 })]) {
    assert.equal(empty.text, ''); assert.equal(empty.truncated, false); assert.equal(empty.nextOffset, empty.offset);
  }
  for (const maxBytes of [0, -1, 8193, 1.5]) assert.throws(() => runReadProgram(bytes, { maxBytes }), /INVALID_READ_RANGE/);
  assert.throws(() => runReadProgram(bytes, { offset: Number.MAX_SAFE_INTEGER + 1 }), /INVALID_READ_RANGE/);
});
test('read/write reject lexical escape and encode command metacharacters as data', () => {
  for (const value of ['/etc/passwd', '/workspace2/a', '../a', '/workspace/../a', '/workspace', '', 'a\0b']) assert.throws(() => workspacePath(value));
  assert.equal(workspacePath('src/a.mjs'), '/workspace/src/a.mjs');
  const content = "'\nDSH_REVIEW_NODE\n$(touch /host-escape)\n";
  const script = fileScript('write', { path: 'a\nquoted', content });
  assert.ok(!script.includes(content));
  assert.ok(script.startsWith("node <<'DSH_REVIEW_NODE'"));
  const encoded = script.match(/Buffer\.from\('([A-Za-z0-9+/=]+)'/)[1];
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString()), { operation: 'write', path: '/workspace/a\nquoted', content });
  assert.match(script, /O_NOFOLLOW/);
  assert.match(script, /st\.nlink !== 1/);
  assert.match(script, /realpathSync/);
});
