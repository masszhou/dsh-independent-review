import path from 'node:path';
const fail = code => { throw new Error(code); };

export function workspacePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.length > 4096) fail('INVALID_WORKSPACE_PATH');
  const resolved = path.posix.resolve('/workspace', value);
  if (!resolved.startsWith('/workspace/')) fail('PATH_OUTSIDE_WORKSPACE');
  return resolved;
}

// Stateless byte pagination: retain incomplete trailing bytes for the next page.
// The same pure decoder is embedded in the container program, not run on Host files.
export function utf8Page(bytes, offset, fileSize) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 8192 || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(fileSize) || fileSize < 0) throw new Error('INVALID_UTF8_PAGE');
  const atEOF = offset + bytes.length >= fileSize;
  if (!bytes.length && !atEOF) throw new Error('FILE_CHANGED_DURING_READ');
  if (bytes.length && (bytes[0] & 0xc0) === 0x80) throw new Error('UTF8_OFFSET_NOT_BOUNDARY');
  let text;
  try {
    // ignoreBOM=true preserves a genuine BOM so byte offsets remain exact.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: !atEOF });
  } catch { throw new Error('UTF8_UNSUPPORTED_ENCODING'); }
  const consumed = Buffer.byteLength(text, 'utf8');
  if (!consumed && bytes.length) throw new Error('UTF8_PAGE_TOO_SMALL');
  const nextOffset = offset + consumed;
  return { offset, nextOffset, truncated: nextOffset < fileSize, encoding: 'utf-8', text };
}

// Only this script, never a Host filesystem operation, reads or writes task files.
export function fileScript(operation, args) {
  if (!['read', 'write'].includes(operation)) fail('INVALID_FILE_OPERATION');
  const request = { ...args, path: workspacePath(args.path), operation,
    ...(operation === 'read' ? { offset: args.offset ?? 0, maxBytes: args.maxBytes ?? 8192 } : {}) };
  if (operation === 'read' && (!Number.isSafeInteger(request.offset) || request.offset < 0 ||
      !Number.isInteger(request.maxBytes) || request.maxBytes < 1 || request.maxBytes > 8192)) throw new Error('INVALID_READ_RANGE');
  const encoded = Buffer.from(JSON.stringify(request)).toString('base64');
  return `node <<'DSH_REVIEW_NODE'\nconst fs = require('node:fs');\nconst path = require('node:path');\n${utf8Page.toString()}\nconst r = JSON.parse(Buffer.from('${encoded}', 'base64').toString('utf8'));\nconst root = fs.realpathSync(process.cwd());\nr.path = path.join(root, r.path.slice('/workspace/'.length));\nconst inside = p => p.startsWith(root + '/');\nconst parentFd = fs.openSync(path.dirname(r.path), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);\nconst parent = fs.realpathSync('/proc/self/fd/' + parentFd);\nif (!inside(parent) && parent !== root) throw Error('PATH_OUTSIDE_WORKSPACE');\nconst target = '/proc/self/fd/' + parentFd + '/' + path.basename(r.path);\nlet stat;\ntry { stat = fs.lstatSync(target); } catch (e) { if (e.code !== 'ENOENT') throw e; }\nif (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw Error('NON_REGULAR_FILE');\nif (stat && !inside(fs.realpathSync(target))) throw Error('PATH_OUTSIDE_WORKSPACE');\nif (r.operation === 'read') {\n  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);\n  try {\n    const st = fs.fstatSync(fd);\n    if (!inside(fs.realpathSync('/proc/self/fd/' + fd))) throw Error('PATH_OUTSIDE_WORKSPACE');\n    if (!st.isFile() || st.nlink !== 1) throw Error('NON_REGULAR_FILE');\n    const buffer = Buffer.alloc(r.maxBytes);\n    const count = fs.readSync(fd, buffer, 0, buffer.length, r.offset);\n    console.log(JSON.stringify({path:r.path,...utf8Page(buffer.subarray(0,count),r.offset,st.size)}));\n  } finally { fs.closeSync(fd); }\n} else {\n  const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);\n  try {\n    const st = fs.fstatSync(fd);\n    if (!inside(fs.realpathSync('/proc/self/fd/' + fd))) throw Error('PATH_OUTSIDE_WORKSPACE');\n    if (!st.isFile() || st.nlink !== 1) throw Error('NON_REGULAR_FILE');\n    fs.ftruncateSync(fd, 0);\n    fs.writeFileSync(fd, r.content, 'utf8');\n    console.log(JSON.stringify({path:r.path,bytes:Buffer.byteLength(r.content)}));\n  } finally { fs.closeSync(fd); }\n}\nfs.closeSync(parentFd);\nDSH_REVIEW_NODE\n`;
}
