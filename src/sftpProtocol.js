'use strict';

/**
 * SFTP binary protocol codec, following draft-ietf-secsh-filexfer-13
 * (protocol version 6). Per its section 5.1, a client that must talk to
 * servers speaking noncontiguous versions (OpenSSH implements only 3)
 * SHOULD send '3' in INIT; we therefore negotiate version 3 on the wire
 * but parse attributes per the negotiated version: v3 servers send the
 * legacy flag set (UIDGID 0x2, ACMODTIME 0x8), while a v6 server would
 * use the draft-13 set (0x2 reserved; ACCESSTIME 0x8, CREATETIME 0x10,
 * MODIFYTIME 0x20, OWNERGROUP 0x80, SUBSECOND_TIMES 0x100).
 *
 * Wire format: uint32 length (not counting itself) + `length` bytes of
 * [type byte][payload]. The length covers the type byte too — forgetting
 * that makes the peer wait for a phantom extra byte.
 */

// Request opcodes.
const OP = {
  INIT: 1,
  OPEN: 3,
  CLOSE: 4,
  READ: 5,
  WRITE: 6,
  LSTAT: 7,
  FSTAT: 8,
  OPENDIR: 11,
  READDIR: 12,
  REMOVE: 13,
  MKDIR: 14,
  RMDIR: 15,
  STAT: 17,
  RENAME: 18,
};

// Response opcodes.
const RE = {
  VERSION: 2,
  STATUS: 101,
  HANDLE: 102,
  DATA: 103,
  NAME: 104,
  ATTRS: 105,
};

// Status codes.
const ST = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  BAD_MESSAGE: 5,
  BAD_HANDLE: 6,
};

// Open() flags.
const PFLAG = { READ: 1, WRITE: 2, APPEND: 4, CREAT: 8, TRUNC: 16, EXCL: 32 };

// Attribute flags. v3 (OpenSSH filexfer.h) and draft-13 v6 differ:
// v6 reserves 0x2 and splits times/owner group.
const AFLAG_V3 = {
  SIZE: 0x00000001,
  UIDGID: 0x00000002,
  PERM: 0x00000004,
  ACMODTIME: 0x00000008,
  EXTENDED: 0x80000000,
};
const AFLAG_V6 = {
  SIZE: 0x00000001,
  PERM: 0x00000004,
  ACCESSTIME: 0x00000008,
  CREATETIME: 0x00000010,
  MODIFYTIME: 0x00000020,
  OWNERGROUP: 0x00000080,
  SUBSECOND_TIMES: 0x00000100,
  EXTENDED: 0x80000000,
};
const S_IFDIR = 0o040000;
const S_IFMT = 0o170000;

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

/** uint64 as two uint32 (high first). */
function u64(n) {
  const hi = Math.floor(n / 2 ** 32);
  const lo = n >>> 0;
  return Buffer.concat([u32(hi), u32(lo)]);
}

function str(s) {
  const body = Buffer.from(String(s), 'utf8');
  return Buffer.concat([u32(body.length), body]);
}

function packet(type, payload) {
  const body = Buffer.concat([Buffer.from([type]), payload || Buffer.alloc(0)]);
  return Buffer.concat([u32(body.length), body]);
}

/** Incremental reader over a payload slice. */
function makeReader(buf) {
  let off = 0;
  return {
    get off() {
      return off;
    },
    get remaining() {
      return buf.length - off;
    },
    u32() {
      const v = buf.readUInt32BE(off);
      off += 4;
      return v;
    },
    u64() {
      const hi = buf.readUInt32BE(off);
      const lo = buf.readUInt32BE(off + 4);
      off += 8;
      return hi * 2 ** 32 + lo;
    },
    str() {
      const n = buf.readUInt32BE(off);
      off += 4;
      const s = buf.toString('utf8', off, off + n);
      off += n;
      return s;
    },
    bytes(n) {
      const b = Buffer.from(buf.subarray(off, off + n));
      off += n;
      return b;
    },
  };
}

/** v6 time encoding: uint32 secs, then uint32 nanos when SUBSECOND_TIMES. */
function readTimeV6(r, subsecond) {
  const secs = r.u32();
  const nano = subsecond ? r.u32() : 0;
  return secs * 1000 + Math.round(nano / 1e6);
}

/**
 * Parse an attributes block per the negotiated protocol version.
 * @param {object} r     reader positioned at the flags uint32
 * @param {number} version 3 (legacy) or 6 (draft-13)
 * @returns {object} {size?, uid?, gid?, perm?, atime?, ctime?, mtime?}
 */
function parseAttrs(r, version = 3) {
  const flags = r.u32();
  const attrs = {};
  if (version === 6) {
    if (flags & AFLAG_V6.SIZE) {
      attrs.size = r.u64();
    }
    if (flags & AFLAG_V6.PERM) {
      attrs.perm = r.u32();
    }
    const sub = Boolean(flags & AFLAG_V6.SUBSECOND_TIMES);
    if (flags & AFLAG_V6.ACCESSTIME) {
      attrs.atime = readTimeV6(r, sub);
    }
    if (flags & AFLAG_V6.CREATETIME) {
      attrs.ctime = readTimeV6(r, sub);
    }
    if (flags & AFLAG_V6.MODIFYTIME) {
      attrs.mtime = readTimeV6(r, sub);
    }
    if (flags & AFLAG_V6.OWNERGROUP) {
      attrs.uid = r.u32();
      attrs.gid = r.u32();
    }
  } else {
    if (flags & AFLAG_V3.SIZE) {
      attrs.size = r.u64();
    }
    if (flags & AFLAG_V3.UIDGID) {
      attrs.uid = r.u32();
      attrs.gid = r.u32();
    }
    if (flags & AFLAG_V3.PERM) {
      attrs.perm = r.u32();
    }
    if (flags & AFLAG_V3.ACMODTIME) {
      // OpenSSH (and the v3 wire reality) sends two bare uint32 seconds
      // here — no timespec flag word, no nanoseconds.
      attrs.atime = r.u32() * 1000;
      attrs.mtime = r.u32() * 1000;
    }
  }
  if (flags & AFLAG_V6.EXTENDED) {
    const n = r.u32();
    for (let i = 0; i < n; i++) {
      r.str();
      r.str();
    }
  }
  return attrs;
}

function isDirectory(attrs) {
  return typeof attrs.perm === 'number' && (attrs.perm & S_IFMT) === S_IFDIR;
}

// ---- response parsers -------------------------------------------------

function parseStatus(r) {
  return { code: r.u32(), message: r.str(), language: r.str() };
}

function parseHandle(r) {
  return { handle: r.str() };
}

/** DATA payload: uint32 length + bytes. */
function parseData(r) {
  return { data: r.bytes(r.u32()) };
}

/** NAME payload: uint32 count, then count * (filename, longname, attrs). */
function parseName(r, version = 3) {
  const count = r.u32();
  const entries = [];
  for (let i = 0; i < count; i++) {
    const filename = r.str();
    const longname = r.str();
    const attrs = parseAttrs(r, version);
    entries.push({ filename, longname, attrs });
  }
  return { entries };
}

// ---- request builders ------------------------------------------------

function requestInit() {
  return packet(OP.INIT, u32(3));
}

function requestOpen(id, path, flags) {
  return packet(OP.OPEN, Buffer.concat([u32(id), str(path), u32(flags), u32(0)]));
}

function requestClose(id, handle) {
  return packet(OP.CLOSE, Buffer.concat([u32(id), str(handle)]));
}

function requestRead(id, handle, offset, count) {
  return packet(OP.READ, Buffer.concat([u32(id), str(handle), u64(offset), u32(count)]));
}

function requestWrite(id, handle, offset, data) {
  return packet(OP.WRITE, Buffer.concat([u32(id), str(handle), u64(offset), u32(data.length), data]));
}

function requestStat(id, path) {
  return packet(OP.STAT, Buffer.concat([u32(id), str(path)]));
}

function requestOpendir(id, path) {
  return packet(OP.OPENDIR, Buffer.concat([u32(id), str(path)]));
}

function requestReaddir(id, handle) {
  return packet(OP.READDIR, Buffer.concat([u32(id), str(handle)]));
}

function requestMkdir(id, path) {
  return packet(OP.MKDIR, Buffer.concat([u32(id), str(path), u32(0)]));
}

function requestRmdir(id, path) {
  return packet(OP.RMDIR, Buffer.concat([u32(id), str(path)]));
}

function requestRemove(id, path) {
  return packet(OP.REMOVE, Buffer.concat([u32(id), str(path)]));
}

function requestRename(id, oldPath, newPath) {
  return packet(OP.RENAME, Buffer.concat([u32(id), str(oldPath), str(newPath)]));
}

/**
 * Incremental packet framer: feed() accepts arbitrary chunks and emits
 * complete packets (type byte + payload) via onPacket.
 */
class PacketParser {
  constructor(onPacket) {
    this.onPacket = onPacket;
    this.buf = Buffer.alloc(0);
  }

  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len < 1 || len > 1 << 24) {
        throw new Error(`sftp: invalid packet length ${len}`);
      }
      if (this.buf.length < 4 + len) {
        break;
      }
      this.onPacket(this.buf.subarray(4, 4 + len));
      this.buf = this.buf.subarray(4 + len);
    }
  }
}

module.exports = {
  OP, RE, ST, PFLAG, AFLAG_V3, AFLAG_V6, S_IFMT, S_IFDIR,
  u32, u64, str, packet, makeReader, parseAttrs, isDirectory,
  parseStatus, parseHandle, parseData, parseName,
  requestInit, requestOpen, requestClose, requestRead, requestWrite,
  requestStat, requestOpendir, requestReaddir, requestMkdir, requestRmdir,
  requestRemove, requestRename,
  PacketParser,
};