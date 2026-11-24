/**
 * Enterprise (企业内置) model discovery, shared by both hosts.
 *
 * A Trae enterprise tenant's "enterprise built-in" models are ordinary
 * `config_source: 2` custom models: the tenant console owns their provider
 * URL and key, and the client is expected to call the provider directly
 * (`custom_config.client_connect === true`) rather than through
 * `llm_utils_chat`. The public SOLO gateway answers `4001` for them, which is
 * why the SOLO loopback shim cannot expose them.
 *
 * The provider key in the catalog is not plaintext. It is the Trae native
 * credential envelope: base64(nonce[12] || AES-256-GCM ciphertext || tag[16]),
 * with a key/AAD taken from the installed Trae client's own build constants —
 * the desktop DLLs when they exist (`ai_agent.dll`), otherwise the Trae CLI
 * (`traex`) executable, which carries the same constants for the Linux /
 * CLI-only case. The derivation is the same contract the Trae native client
 * (and the magpie-agent-trae-intl project) uses; only the marker bytes are
 * read, never the client's own credentials.
 *
 * This module only knows how to *find* and *decrypt* the rows. Turning them
 * into model descriptors, caching the catalog, and routing a request to the
 * right transport lives in `enterprise-providers.js`, which both the Pi entry
 * point and the OMP adapter drive; the SOLO roster keeps using the shim.
 */
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  REGION_GATEWAYS,
  TraeCredentialStore,
  buildTraeCnHeaders,
  regionOfCredential,
  resolveTraeIdentity,
  traeWindowsAppNames,
} from "./trae-core.js";

/** Markers embedded by Trae's Rust crypto module. */
const HARNESS_MARKER = "key too shortrandom too short";
const AI_AGENT_MARKER = "apps\\icube_server_rs\\crates\\llm-client\\src\\crypto\\crypto.rs";
const HARNESS_PREFIX_BYTES = 84;
const AI_AGENT_PREFIX_BYTES = 94;

const HARNESS_SHAPE = /^[0-9a-f]{84}$/;
const AI_AGENT_SHAPE = /^[0-9a-f]{64}[0-9]{10}[0-9a-f]{20}$/;

/**
 * Machine-code sequence that materializes the 10-digit AAD in newer Windows
 * clients that no longer ship `ai_agent.dll`.
 *
 * It writes the AAD's first 8 digits with `movabs rax, imm64; mov [rsp+slot], rax`
 * and the last 2 digits with `mov word ptr [rsp+lastWord], imm16`, then calls
 * the cipher with the AAD pointer and length 10. The three stack offsets encode
 * the slot consistently, which keeps the match unambiguous.
 */
const AAD_INITIALIZER = new RegExp(
  String.raw`\x66\xc7\x44\x24(?<zeroWord>.)\x00\x00\xc7\x44\x24(?<zeroDword>.)\x00\x00\x00\x00` +
    String.raw`\x48\xb8(?<first>[0-9]{8})\x48\x89\x44\x24(?<block>.)\x66\xc7\x44\x24(?<lastWord>.)(?<last>[0-9]{2})` +
    String.raw`\x48\x8d\x54\x24\k<block>\x41\xb8\x01\x00\x00\x00`,
  "gs",
);

/** Read at most 1 MiB per step; the DLLs are hundreds of MiB. */
const SCAN_CHUNK_BYTES = 1024 * 1024;

/**
 * Locate the marker in one DLL and keep the `prefixBytes` bytes before it.
 * Mirrors the native client's own scanner: exactly one marker, and the
 * candidate must lie wholly inside the current chunk window.
 */
export function findMarkerPrefix(file, marker, prefixBytes) {
  const markerBytes = Buffer.from(marker, "ascii");
  const tailBytes = prefixBytes + markerBytes.length;
  const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
  const candidates = [];
  let tail = Buffer.alloc(0);
  let total = 0;
  let handle;
  try {
    handle = openSync(file, "r");
  } catch {
    throw new Error(`enterprise models: cannot open ${file}`);
  }
  try {
    let count;
    while ((count = readSync(handle, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count);
      const window = tail.length > 0 ? Buffer.concat([tail, current]) : current;
      const windowStart = total - tail.length;
      let at = -1;
      while ((at = window.indexOf(markerBytes, at + 1)) >= 0) {
        if (at >= prefixBytes && windowStart + at + markerBytes.length > total) {
          candidates.push(Buffer.from(window.subarray(at - prefixBytes, at)));
        }
      }
      total += count;
      tail = Buffer.from(window.subarray(Math.max(0, window.length - tailBytes)));
    }
  } finally {
    closeSync(handle);
  }
  if (candidates.length === 0) {
    throw new Error(`enterprise models: credential marker not found in ${file}`);
  }
  if (candidates.length > 1) {
    throw new Error(`enterprise models: credential marker is ambiguous in ${file}`);
  }
  return candidates[0];
}

/**
 * Install directories the Trae CN installer registered for this user.
 *
 * The default per-user location is `%LOCALAPPDATA%\Programs\Trae CN`, but the
 * installer honours a custom directory (`D:\Program Files\Trae.CN` on the
 * machine this was reported from). Probing only the default path therefore
 * failed on an installed client and made every enterprise row disappear, so the
 * registry — where the installer always records the real location — is read
 * first. `reg.exe` is spawned at most once per discovery, which only happens on
 * accounts whose tenant actually publishes enterprise models.
 */
export function windowsTraeInstallLocations(execFileSyncImpl = execFileSync) {
  const hives = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  const locations = [];
  for (const hive of hives) {
    let output;
    try {
      output = execFileSyncImpl("reg.exe", ["query", hive, "/s"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      // Missing hive (32-bit view on ARM, no access): just no candidates.
      continue;
    }
    let record = undefined;
    const records = [];
    for (const line of String(output).split(/\r?\n/)) {
      if (/^[^\s]/.test(line)) {
        record = {};
        records.push(record);
        continue;
      }
      if (record === undefined || line.trim() === "") continue;
      const value = /^\s+(\S+)\s+REG_\w+\s+(.*)$/.exec(line);
      if (value === null) continue;
      record[value[1].toLowerCase()] = value[2].trim();
    }
    for (const item of records) {
      const name = item.displayname ?? "";
      if (!/trae/i.test(name)) continue;
      const location = (item.installlocation ?? "").replace(/^"|"$/g, "").trim();
      if (location !== "") {
        locations.push(location);
        continue;
      }
      // Some installers only record the executable (`DisplayIcon`).
      const icon = (item.displayicon ?? "").replace(/^"|"$/g, "").replace(/,\d+$/, "").trim();
      if (icon !== "") locations.push(dirname(icon));
    }
  }
  return [...new Set(locations)];
}

/** Installed Trae app roots to probe, most likely first. */
export function traeAppRoots(platform = process.platform, home = homedir(), env = process.env, execFileSyncImpl = execFileSync) {
  const roots = [];
  if (platform === "win32") {
    // Explicit override, for an install the registry does not describe.
    const override = typeof env.TRAE_CN_APP_ROOT === "string" ? env.TRAE_CN_APP_ROOT.trim() : "";
    if (override !== "") {
      roots.push(override.endsWith("app") ? override : join(override, "resources", "app"));
    }
    for (const location of windowsTraeInstallLocations(execFileSyncImpl)) {
      roots.push(join(location, "resources", "app"));
    }
    const localRoots = [env.LOCALAPPDATA, join(home, "AppData", "Local")].filter(
      (value, index, all) => typeof value === "string" && value !== "" && all.indexOf(value) === index,
    );
    const programRoots = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"]].filter(
      (value, index, all) => typeof value === "string" && value !== "" && all.indexOf(value) === index,
    );
    for (const root of localRoots) {
      for (const name of traeWindowsAppNames("cn")) roots.push(join(root, "Programs", name, "resources", "app"));
    }
    for (const root of programRoots) {
      for (const name of traeWindowsAppNames("cn")) roots.push(join(root, name, "resources", "app"));
    }
  } else if (platform === "darwin") {
    roots.push(join("/Applications", "Trae CN.app", "Contents", "Resources", "app"));
  }
  return [...new Set(roots)];
}

/** Derive the AES-256-GCM key/AAD from the 94-char marker material. */
function deriveProfile(material) {
  if (!AI_AGENT_SHAPE.test(material)) throw new Error("credential markers have an unexpected shape");
  const key = Buffer.from(material.slice(0, 64), "hex");
  const salt = Buffer.from(material.slice(74, 94), "hex");
  for (let index = 0; index < 8; index += 1) key[index] ^= salt[index];
  salt.fill(0);
  return { key, aad: Buffer.from(material.slice(64, 74), "ascii") };
}

/**
 * Recover the 94-char marker material from harness.dll alone on newer clients.
 *
 * The 84-hex key+salt run is still in front of the `key too shortrandom too
 * short` panic string, but the 10-digit AAD is no longer stored next to it as
 * text. The client materializes it in code, so read it from that instruction
 * sequence and splice it back between key and salt.
 */
function readHarnessOnlyMaterial(file) {
  const markerBytes = Buffer.from(HARNESS_MARKER, "ascii");
  const harnessPrefixes = new Set();
  const aads = new Set();
  let handle;
  try {
    handle = openSync(file, "r");
  } catch {
    throw new Error(`enterprise models: cannot open ${file}`);
  }
  const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
  let tail = Buffer.alloc(0);
  try {
    let count;
    while ((count = readSync(handle, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count);
      const window = tail.length > 0 ? Buffer.concat([tail, current]) : current;
      let at = -1;
      while ((at = window.indexOf(markerBytes, at + 1)) >= 0) {
        if (at >= HARNESS_PREFIX_BYTES) {
          harnessPrefixes.add(window.subarray(at - HARNESS_PREFIX_BYTES, at).toString("ascii"));
        }
      }
      for (const match of window.toString("latin1").matchAll(AAD_INITIALIZER)) {
        const { zeroWord, zeroDword, first, block, lastWord, last } = match.groups;
        const slot = block.charCodeAt(0);
        if (zeroWord.charCodeAt(0) !== slot + 14 || zeroDword.charCodeAt(0) !== slot + 10 ||
            lastWord.charCodeAt(0) !== slot + 8) continue;
        aads.add(first + last);
      }
      tail = Buffer.from(window.subarray(Math.max(0, window.length - 256)));
    }
  } finally {
    closeSync(handle);
  }
  if (harnessPrefixes.size === 0) throw new Error(`enterprise models: credential marker not found in ${file}`);
  if (harnessPrefixes.size > 1) throw new Error(`enterprise models: credential marker is ambiguous in ${file}`);
  if (aads.size === 0) throw new Error(`enterprise models: credential AAD not found in ${file}`);
  if (aads.size > 1) throw new Error(`enterprise models: credential AAD is ambiguous in ${file}`);
  const harness = [...harnessPrefixes][0];
  if (!HARNESS_SHAPE.test(harness)) throw new Error("credential markers have an unexpected shape");
  return `${harness.slice(0, 64)}${[...aads][0]}${harness.slice(64)}`;
}

/**
 * The Trae CLI (`traex`) is the second client that opens the tenant envelope.
 *
 * On a machine with only the CLI installed (the Linux / CLI-only case) there
 * are no desktop DLLs to read, but `traex` carries the same build constants
 * inside `traex_model_gateway::custom_model_ak::decrypt_custom_model_api_key`:
 * an 8-byte key prefix (`movabs`), a 32-byte key block in `.rodata` whose last
 * 24 bytes are the base36 tail, and a 10-digit AAD next to it. The envelope
 * itself (format, nonce, tag) is byte-identical to the desktop's.
 *
 * The binary is ELF64. Symbols locate the helper when available; stripped
 * binaries are scanned for its local instruction pattern instead of fixed file
 * offsets. A candidate is only accepted when it actually opens a tenant envelope.
 */
const CLI_HELPER_MARKER = "decrypt_custom_model_api_key";
const CLI_HELPER_BYTES = 0x800;
const CLI_SYMTAB_CHUNK_BYTES = 4 * 1024 * 1024;
const CLI_AAD_SHAPE = /^[0-9]{10}$/;
const CLI_KEY_TAIL_SHAPE = /^[a-z0-9]{24}$/;
const CLI_MOVUPS_RIP = Buffer.from([0x0f, 0x10, 0x05]);
const CLI_STRIPPED_CODE_RADIUS = 0x400;

/** Trae CLI (`traex`) executables to probe, most likely first. */
export function traeCliBinaryCandidates(platform = process.platform, home = homedir(), env = process.env) {
  const binaries = [];
  const explicit = typeof env.TRAE_CLI_BIN === "string" ? env.TRAE_CLI_BIN.trim() : "";
  if (explicit !== "") binaries.push(explicit);
  const cliHomes = [];
  const override = typeof env.TRAECLI_HOME === "string" ? env.TRAECLI_HOME.trim() : "";
  if (override !== "") cliHomes.push(override);
  if (platform === "linux") {
    const dataHome = typeof env.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME !== "" ? env.XDG_DATA_HOME : join(home, ".local", "share");
    cliHomes.push(join(dataHome, "traecli"));
  } else if (platform === "darwin") {
    cliHomes.push(join(home, ".local", "share", "traecli"));
    cliHomes.push(join(home, "Library", "Application Support", "traecli"));
  } else if (platform === "win32") {
    if (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA !== "") cliHomes.push(join(env.LOCALAPPDATA, "TraeCLI"));
    cliHomes.push(join(home, "AppData", "Local", "TraeCLI"));
  }
  const name = platform === "win32" ? "traex.exe" : "traex";
  for (const cliHome of cliHomes) binaries.push(join(cliHome, "current", name));
  return [...new Set(binaries)];
}

/** Read exactly `length` bytes at `position`, or throw. */
function readExactly(handle, position, length) {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const read = readSync(handle, buffer, filled, length - filled, position + filled);
    if (read <= 0) throw new Error("unexpected end of executable");
    filled += read;
  }
  return buffer;
}

/** Section headers of one ELF64 executable. */
function parseElfSections(handle) {
  const ident = readExactly(handle, 0, 16);
  if (ident.readUInt32BE(0) !== 0x7f454c46) throw new Error("not an ELF executable");
  if (ident[4] !== 2) throw new Error("unsupported Trae CLI executable layout");
  const littleEndian = ident[5] === 1;
  const u16 = (buffer, at) => (littleEndian ? buffer.readUInt16LE(at) : buffer.readUInt16BE(at));
  const u32 = (buffer, at) => (littleEndian ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at));
  const u64 = (buffer, at) => Number(littleEndian ? buffer.readBigUInt64LE(at) : buffer.readBigUInt64BE(at));
  const header = readExactly(handle, 0, 64);
  const tableOffset = u64(header, 0x28);
  const entrySize = u16(header, 0x3a);
  const count = u16(header, 0x3c);
  if (tableOffset === 0 || entrySize < 64 || count === 0) throw new Error("missing section table");
  const table = readExactly(handle, tableOffset, entrySize * count);
  const sections = [];
  for (let index = 0; index < count; index += 1) {
    const at = index * entrySize;
    sections.push({
      type: u32(table, at + 0x04),
      flags: u64(table, at + 0x08),
      address: u64(table, at + 0x10),
      offset: u64(table, at + 0x18),
      size: u64(table, at + 0x20),
      link: u32(table, at + 0x28),
      entrySize: u64(table, at + 0x38),
    });
  }
  return { sections, littleEndian, u32, u64 };
}

/** File offset of one virtual address, or `undefined` when nothing maps it. */
function elfFileOffset(sections, address) {
  for (const section of sections) {
    if (section.type === 8 || section.address === 0 || section.size === 0) continue; // SHT_NOBITS
    if (address >= section.address && address < section.address + section.size) {
      return section.offset + (address - section.address);
    }
  }
  return undefined;
}

/** First symbol whose (mangled) name contains `needle`. */
function findElfSymbol(handle, elf, needle) {
  const { sections, littleEndian } = elf;
  const u64 = (buffer, at) => Number(littleEndian ? buffer.readBigUInt64LE(at) : buffer.readBigUInt64BE(at));
  for (const table of sections) {
    if (table.type !== 2) continue; // SHT_SYMTAB
    const strings = sections[table.link];
    if (strings === undefined) continue;
    const names = readExactly(handle, strings.offset, strings.size);
    const stride = table.entrySize === 0 ? 24 : table.entrySize;
    const chunkSize = Math.max(stride, Math.floor(CLI_SYMTAB_CHUNK_BYTES / stride) * stride);
    for (let base = 0; base < table.size; base += chunkSize) {
      const chunk = readExactly(handle, table.offset + base, Math.min(chunkSize, table.size - base));
      for (let at = 0; at + stride <= chunk.length; at += stride) {
        const nameOffset = littleEndian ? chunk.readUInt32LE(at) : chunk.readUInt32BE(at);
        if (nameOffset === 0 || nameOffset >= names.length) continue;
        const end = names.indexOf(0, nameOffset);
        const name = names.toString("latin1", nameOffset, end < 0 ? names.length : end);
        if (!name.includes(needle)) continue;
        return { name, value: u64(chunk, at + 8), size: u64(chunk, at + 16) };
      }
    }
  }
  return undefined;
}

/**
 * Every (key, AAD) pair the helper's code can be describing.
 *
 * Reading the instruction operands, not fixed offsets: `movabs` gives the
 * 8-byte prefix, the two adjacent 16-byte `movups` give the key block tail,
 * and the `lea` that feeds the 10-byte AAD does the rest. Shape checks keep
 * unrelated constants out; `readCliCredentialProfile` then proves the answer
 * against a real envelope.
 */
function cliCredentialCandidates(handle, sections, code, base) {
  const prefixes = [];
  for (let at = 0; at + 20 <= code.length; at += 1) {
    if (code[at] !== 0x48 || code[at + 1] !== 0xb8) continue; // movabs $imm64,%rax
    if (code[at + 10] !== 0x48 || code[at + 11] !== 0x89 || code[at + 12] !== 0x44 || code[at + 13] !== 0x24) continue;
    prefixes.push(Buffer.from(code.subarray(at + 2, at + 10)));
  }
  const blocks = [];
  for (let at = 0; at + 7 <= code.length; at += 1) {
    if (code[at] !== 0x0f || code[at + 1] !== 0x10 || code[at + 2] !== 0x05) continue; // movups rel32(%rip),%xmm0
    const address = base + at + 7 + code.readInt32LE(at + 3);
    const offset = elfFileOffset(sections, address);
    if (offset === undefined) continue;
    blocks.push({ address, bytes: readExactly(handle, offset, 16) });
  }
  const aads = [];
  for (let at = 0; at + 7 <= code.length; at += 1) {
    if (code[at] !== 0x48 || code[at + 1] !== 0x8d || code[at + 2] !== 0x0d) continue; // lea rel32(%rip),%rcx
    const address = base + at + 7 + code.readInt32LE(at + 3);
    const offset = elfFileOffset(sections, address);
    if (offset === undefined) continue;
    const text = readExactly(handle, offset, 10).toString("ascii");
    if (CLI_AAD_SHAPE.test(text)) aads.push(Buffer.from(text, "ascii"));
  }
  const candidates = [];
  for (let index = 0; index + 1 < blocks.length; index += 1) {
    const first = blocks[index];
    const second = blocks[index + 1];
    if (second.address !== first.address + 16) continue;
    const tail = Buffer.concat([first.bytes.subarray(8), second.bytes]);
    if (!CLI_KEY_TAIL_SHAPE.test(tail.toString("latin1"))) continue;
    for (const prefix of prefixes) {
      for (const aad of aads) {
        const key = Buffer.concat([prefix, tail]);
        if (!candidates.some((item) => item.key.equals(key) && item.aad.equals(aad))) candidates.push({ key, aad });
      }
    }
  }
  return candidates;
}

/** Locate helper-shaped block pairs in executable sections of a stripped CLI. */
function strippedCliCredentialCandidates(handle, elf) {
  const candidates = [];
  const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
  for (const section of elf.sections) {
    if (section.type !== 1 || (section.flags & 0x4) === 0 || section.size === 0) continue;
    let tail = Buffer.alloc(0);
    let consumed = 0;
    let previousBlock;
    while (consumed < section.size) {
      const count = readSync(
        handle,
        chunk,
        0,
        Math.min(chunk.length, section.size - consumed),
        section.offset + consumed,
      );
      if (count <= 0) throw new Error("unexpected end of executable");
      const current = chunk.subarray(0, count);
      const window = tail.length > 0 ? Buffer.concat([tail, current]) : current;
      let at = -1;
      while ((at = window.indexOf(CLI_MOVUPS_RIP, at + 1)) >= 0) {
        if (at + 7 > window.length) break;
        const instructionOffset = consumed - tail.length + at;
        if (instructionOffset + 7 <= consumed) continue;
        const instructionAddress = section.address + instructionOffset;
        const targetAddress = instructionAddress + 7 + window.readInt32LE(at + 3);
        const targetOffset = elfFileOffset(elf.sections, targetAddress);
        const targetEnd = elfFileOffset(elf.sections, targetAddress + 15);
        if (targetOffset === undefined || targetEnd !== targetOffset + 15) continue;
        const block = {
          address: targetAddress,
          codeOffset: instructionOffset,
          bytes: readExactly(handle, targetOffset, 16),
        };
        if (previousBlock !== undefined && block.address === previousBlock.address + 16) {
          const keyTail = Buffer.concat([previousBlock.bytes.subarray(8), block.bytes]);
          if (CLI_KEY_TAIL_SHAPE.test(keyTail.toString("latin1"))) {
            // Keep prefix/AAD combinations local to the pair instead of mixing
            // unrelated constants from the CLI's hundreds of MiB of code.
            const start = Math.max(0, previousBlock.codeOffset - CLI_STRIPPED_CODE_RADIUS);
            const end = Math.min(section.size, previousBlock.codeOffset + CLI_STRIPPED_CODE_RADIUS);
            const code = readExactly(handle, section.offset + start, end - start);
            const local = cliCredentialCandidates(handle, elf.sections, code, section.address + start);
            for (const candidate of local) {
              if (!candidates.some((item) => item.key.equals(candidate.key) && item.aad.equals(candidate.aad))) {
                candidates.push(candidate);
              }
            }
          }
        }
        previousBlock = block;
      }
      consumed += count;
      tail = Buffer.from(window.subarray(Math.max(0, window.length - 6)));
    }
  }
  return candidates;
}

/** Derive the envelope key from the installed Trae CLI (`traex`) executable. */
export function readCliCredentialProfile(options = {}) {
  const binaries = options.cliBinaries ?? traeCliBinaryCandidates(options.platform, options.home, options.env);
  const errors = [];
  for (const binary of binaries) {
    if (!existsSync(binary)) continue;
    let handle;
    try {
      handle = openSync(binary, "r");
      const elf = parseElfSections(handle);
      const symbol = findElfSymbol(handle, elf, CLI_HELPER_MARKER);
      let candidates;
      if (symbol === undefined) {
        if (elf.sections.some((section) => section.type === 2)) {
          throw new Error("credential helper symbol not found");
        }
        candidates = strippedCliCredentialCandidates(handle, elf);
      } else {
        const offset = elfFileOffset(elf.sections, symbol.value);
        if (offset === undefined) throw new Error("credential helper is not backed by a file section");
        const length = Math.min(symbol.size > 0 ? symbol.size : CLI_HELPER_BYTES, 0x4000);
        const code = readExactly(handle, offset, length);
        candidates = cliCredentialCandidates(handle, elf.sections, code, symbol.value);
      }
      if (candidates.length === 0) throw new Error("credential constants not found");
      if (options.ak !== undefined) {
        for (const candidate of candidates) {
          try {
            decodeEnterpriseKey(options.ak, candidate);
            return { ...candidate, cliBinary: binary };
          } catch {
            // Wrong layout for this build: try the next candidate.
          }
        }
        throw new Error("no credential constant opens the tenant envelope");
      }
      if (candidates.length > 1) throw new Error("credential constants are ambiguous");
      return { ...candidates[0], cliBinary: binary };
    } catch (error) {
      errors.push(`${binary}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (handle !== undefined) closeSync(handle);
    }
  }
  throw new Error(
    `enterprise models: no usable Trae CLI install (${errors.join("; ") || "no traex executable"})`,
  );
}

/** Derive the AES-256-GCM key/AAD used by the Trae native credential envelope. */
export function readNativeCredentialProfile(options = {}) {
  const roots = options.appRoots ?? traeAppRoots(options.platform, options.home, options.env);
  const errors = [];
  for (const root of roots) {
    const moduleRoot = join(root, "modules", "ai-agent");
    const harnessFile = join(moduleRoot, "harness.dll");
    const aiAgentFile = join(moduleRoot, "ai_agent.dll");
    const hasAiAgent = existsSync(aiAgentFile);
    const hasHarness = existsSync(harnessFile);
    if (!hasAiAgent && !hasHarness) continue;
    try {
      let material;
      if (hasAiAgent) {
        // The 94-byte run in front of the crypto module's own source path is
        // self-describing: key (64 hex) + AAD (10 digits) + salt (20 hex).
        material = findMarkerPrefix(aiAgentFile, AI_AGENT_MARKER, AI_AGENT_PREFIX_BYTES).toString("ascii");
        if (!AI_AGENT_SHAPE.test(material)) throw new Error("credential markers have an unexpected shape");
        // Builds up to ~2.3.x repeated the key+salt in front of harness.dll's
        // `key too shortrandom too short` panic string; 3.4.x dropped that copy,
        // so harness.dll is optional and only cross-checked when it still has it.
        const harness = hasHarness ? optionalMarkerPrefix(harnessFile, HARNESS_MARKER, HARNESS_PREFIX_BYTES) : undefined;
        if (harness !== undefined) {
          const h = harness.toString("ascii");
          if (!HARNESS_SHAPE.test(h)) throw new Error("credential markers have an unexpected shape");
          if (material.slice(0, 64) !== h.slice(0, 64) || material.slice(74, 94) !== h.slice(64, 84)) {
            throw new Error("credential markers do not agree across DLLs");
          }
        }
      } else {
        // Newer builds drop ai_agent.dll entirely; harness.dll carries the
        // key+salt and the code carries the AAD.
        material = readHarnessOnlyMaterial(harnessFile);
      }
      return { ...deriveProfile(material), appRoot: root };
    } catch (error) {
      errors.push(`${root}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(
    `enterprise models: no usable Trae CN install (${errors.join("; ") || "no Trae CN credential markers under resources/app/modules/ai-agent"})`,
  );
}

/**
 * Same as `findMarkerPrefix`, but `undefined` when the marker is absent.
 *
 * A newer client build than the one we know is not an error: the legacy
 * ai_agent.dll path only cross-checks harness.dll when it still has the copy.
 * An *ambiguous* marker still is one.
 */
function optionalMarkerPrefix(file, marker, prefixBytes) {
  try {
    return findMarkerPrefix(file, marker, prefixBytes);
  } catch (error) {
    if (error instanceof Error && error.message.includes("marker not found")) return undefined;
    throw error;
  }
}

/** Decrypt one `custom_config.ak` envelope with the derived profile. */
export function decodeEnterpriseKey(ak, profile) {
  if (typeof ak !== "string" || ak.trim() === "") throw new Error("enterprise models: empty provider key");
  const buffer = Buffer.from(ak, "base64");
  if (buffer.length < 12 + 16 + 1) throw new Error("enterprise models: provider key envelope is too short");
  const nonce = buffer.subarray(0, 12);
  const tag = buffer.subarray(buffer.length - 16);
  const ciphertext = buffer.subarray(12, buffer.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", profile.key, nonce);
  decipher.setAAD(profile.aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  if (plaintext.trim() === "") throw new Error("enterprise models: provider key decrypted to an empty value");
  return plaintext;
}

/** Wire API and normalized base URL for one Trae custom-model provider. */
function routeFor(provider, baseUrl) {
  const trimmed = String(baseUrl).replace(/\/+$/, "");
  if (provider === "custom_responses_compatible") {
    return { api: "openai-responses", baseUrl: trimmed.replace(/\/responses$/i, "") };
  }
  if (provider === "custom_anthropic_compatible") {
    return {
      api: "anthropic-messages",
      baseUrl: trimmed.replace(/\/v1\/messages$/i, "").replace(/\/messages$/i, ""),
    };
  }
  return {
    api: "openai-completions",
    baseUrl: trimmed.replace(/\/chat\/completions$/i, "").replace(/\/responses$/i, ""),
  };
}

/**
 * Thinking levels an enterprise row may expose.
 *
 * The tenant gateways do not share one vocabulary, so this is the verified
 * intersection rather than what any single vendor supports. Measured against a
 * live CN tenant (2026-12-03), sending `reasoning_effort` on the
 * OpenAI-compatible routes:
 *
 *   - `gemini_pro3.1` (Vertex behind the tenant gateway) accepts
 *     low/medium/high and answers `thinking_level MINIMAL is not supported`
 *     for `minimal`, `Thinking level XHIGH is not supported` for `xhigh`;
 *   - `海外GPT5.5` accepts low/medium/high/xhigh and rejects `minimal`
 *     (`Supported values are: 'none', 'low', 'medium', 'high', and 'xhigh'`);
 *   - `qwen4-max` / `kimi-k3.1-pro` (DashScope compatible mode) accept every
 *     value.
 *
 * `off` is never advertised. The OpenAI-compatible routes have no "do not
 * think" expression — omitting the field only falls back to the gateway's own
 * default — and the Anthropic route rejects `thinking.type: "disabled"`
 * outright (`"thinking.type.disabled" is not supported for this model`).
 */
export const ENTERPRISE_REASONING_LEVELS = Object.freeze(["low", "medium", "high"]);

/** Family probes. Every one captures major (`1`) and optional minor (`2`). */
const CLAUDE_FAMILY = /claude[-_. ]?(?:opus|sonnet|haiku)?[-_. ]?(\d+)(?:[.-](\d+))?/;
const GEMINI_FAMILY = /gemini[-_. ]?(?:pro|flash|ultra|nano)?[-_. ]?(\d+)(?:[.-](\d+))?/;
const GPT_FAMILY = /(?:^|[^a-z])(?:gpt|chatgpt)[-_. ]?(\d+)(?:[.-](\d+))?/;
const QWEN_FAMILY = /qwen[-_. ]?v?(\d+)(?:[.-](\d+))?/;
const KIMI_FAMILY = /kimi[-_. ]?k?(\d+)(?:[.-](\d+))?/;
const DEEPSEEK_VERSIONED = /deepseek[-_. ]?v(\d+)(?:[.-](\d+))?/;
const DEEPSEEK_REASONER = /deepseek[-_. ]?r\d+/;
const GLM_FAMILY = /glm[-_. ]?(\d+)(?:[.-](\d+))?/;
const MINIMAX_FAMILY = /minimax[-_. ]?m(\d+)/;
const DOUBAO_SEED = /doubao[-_. ]?seed[-_. ]?(\d+)(?:[.-](\d+))?/;
/** OpenAI's o-series: `o1`, `o3-mini`, `o4`… but not `opus`. */
const O_SERIES = /(?:^|[^a-z])o[1-9](?:$|[^a-z0-9])/;
/** A console owner who spells it out is always right. */
const EXPLICIT_REASONING = /(thinking|reasoning|推理)/;

/** `[major, minor]` of the first match of `pattern` in `text`, or `undefined`. */
function versionMatch(text, pattern) {
  const match = pattern.exec(text);
  if (match === null) return undefined;
  const major = Number(match[1]);
  if (!Number.isFinite(major)) return undefined;
  const minor = match[2] === undefined ? 0 : Number(match[2]);
  return [major, Number.isFinite(minor) ? minor : 0];
}

/** Whether a parsed version is at or above a floor. */
function atLeast(version, major, minor = 0) {
  if (version === undefined) return false;
  if (version[0] !== major) return version[0] > major;
  return version[1] >= minor;
}

/**
 * Whether one tenant row advertises thinking, and in which dialect.
 *
 * The tenant catalog publishes no reasoning metadata at all: a live
 * `batch_get_detail_param` custom row carries `custom_model_type`, `provider`,
 * `display_config.multimodal`, `prompt_max_tokens` and `max_tokens`, and that
 * is the whole surface — no `reasoning_effort_config`, no feature flags. So the
 * capability has to be inferred from what the console does publish, and two
 * rules keep that inference from sending a parameter the gateway rejects:
 *
 *   1. Only enumerated families with a known floor version qualify (GPT-5+,
 *      Gemini 3 / 2.5, Claude 4+ / 3.7, Qwen 3+, Kimi K3+, DeepSeek R1 / V3.2+,
 *      GLM 4.5+, MiniMax M2+, Doubao Seed 1.6+, the o-series), plus any name
 *      that spells out `thinking`/`reasoning`. A model that is not recognised
 *      keeps the previous conservative behaviour instead of being probed
 *      blind.
 *   2. The dialect follows the wire route. Only Claude 4+ on the Anthropic
 *      route gets `adaptive` (the `thinking.type: "enabled"` form is rejected
 *      by those models), and a non-Claude row on that route gets nothing:
 *      Anthropic's `enabled`/`disabled` forms are exactly what the adaptive
 *      models refuse, and whatever a tenant proxies over that protocol is not
 *      worth guessing.
 *
 * @param {{api?: string, type?: string, names?: string[]}} hints `api` is the
 *   row's wire API, `type` the tenant's `custom_model_type`, `names` every
 *   string the console uses to name the model.
 * @returns {{levels: string[], adaptive: boolean}|undefined}
 */
export function inferEnterpriseThinking(hints = {}) {
  const names = Array.isArray(hints.names) ? hints.names : [];
  const text = [hints.type, ...names]
    .filter((value) => typeof value === "string" && value.trim() !== "")
    .map((value) => value.toLowerCase())
    .join(" ");
  if (text === "") return undefined;
  const levels = [...ENTERPRISE_REASONING_LEVELS];
  const claude = versionMatch(text, CLAUDE_FAMILY);

  if (hints.api === "anthropic-messages") {
    if (atLeast(claude, 4)) return { levels, adaptive: true };
    // 3.7 is the first Claude with extended thinking, and it takes the classic
    // budget form rather than the adaptive one.
    if (atLeast(claude, 3, 7)) return { levels, adaptive: false };
    return undefined;
  }

  if (atLeast(claude, 3, 7)) return { levels, adaptive: false };
  if (atLeast(versionMatch(text, GPT_FAMILY), 5)) return { levels, adaptive: false };
  if (O_SERIES.test(text)) return { levels, adaptive: false };
  const gemini = versionMatch(text, GEMINI_FAMILY);
  if (atLeast(gemini, 2, 5)) return { levels, adaptive: false };
  if (atLeast(versionMatch(text, QWEN_FAMILY), 3)) return { levels, adaptive: false };
  if (atLeast(versionMatch(text, KIMI_FAMILY), 3)) return { levels, adaptive: false };
  if (DEEPSEEK_REASONER.test(text)) return { levels, adaptive: false };
  if (atLeast(versionMatch(text, DEEPSEEK_VERSIONED), 3, 2)) return { levels, adaptive: false };
  if (atLeast(versionMatch(text, GLM_FAMILY), 4, 5)) return { levels, adaptive: false };
  if (atLeast(versionMatch(text, MINIMAX_FAMILY), 2)) return { levels, adaptive: false };
  if (atLeast(versionMatch(text, DOUBAO_SEED), 1, 6)) return { levels, adaptive: false };
  if (EXPLICIT_REASONING.test(text)) return { levels, adaptive: false };
  return undefined;
}

/** Context window: the tenant detail publishes either a scalar or `{dev,max}`. */
function contextWindowOf(detail, row) {
  const prompt = Number(detail.prompt_max_tokens);
  if (Number.isFinite(prompt) && prompt > 0) return Math.floor(prompt);
  const tokens = row.context_window_tokens;
  if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) return Math.floor(tokens);
  if (tokens !== null && typeof tokens === "object") {
    const dev = Number(tokens.dev ?? tokens.default);
    if (Number.isFinite(dev) && dev > 0) return Math.floor(dev);
  }
  return 128000;
}

/**
 * Normalize a `batch_get_detail_param` payload into direct-call models.
 *
 * Only `config_source: 2` rows qualify: those are the tenant console's
 * enterprise models. `config_source: 3` is the member's own custom model and
 * stays out of the shared provider list.
 */
export function parseEnterpriseModels(payload, profile) {
  const groups = Array.isArray(payload?.function_configs)
    ? payload.function_configs
    : payload?.function_configs !== null && typeof payload?.function_configs === "object"
      ? Object.entries(payload.function_configs).map(([name, group]) => ({ function: name, ...group }))
      : [];
  const byRoute = new Map();
  for (const group of groups) {
    if (group === null || typeof group !== "object") continue;
    if (group.error_code !== undefined && group.error_code !== null && group.error_code !== 0 && group.error_code !== "0") {
      continue;
    }
    const rows = Array.isArray(group.config_info_list) ? group.config_info_list : [];
    for (const row of rows) {
      if (row === null || typeof row !== "object") continue;
      if (row.config_source !== 2 || row.config_switch === false) continue;
      const detail = Array.isArray(row.model_detail_list) ? row.model_detail_list[0] : undefined;
      if (detail === null || typeof detail !== "object") continue;
      const config = detail.custom_config;
      if (config === null || typeof config !== "object") continue;
      if (config.status === false || config.client_connect !== true) continue;
      if (typeof config.base_url !== "string" || config.base_url.trim() === "") continue;
      if (typeof config.ak !== "string" || config.ak.trim() === "") continue;
      const modelName = typeof detail.model_name === "string" && detail.model_name.trim() !== ""
        ? detail.model_name.trim()
        : String(row.config_name ?? "").trim();
      if (modelName === "") continue;
      // One unusable row (a key that does not unseal because the client moved,
      // a malformed detail) must not cost the tenant the rest of its models:
      // the same partial-discovery rule the SOLO directory already follows.
      try {
        const provider = typeof detail.provider === "string" && detail.provider !== "" ? detail.provider : "custom";
        const route = routeFor(provider, config.base_url);
        const routeKey = `${route.api}\0${route.baseUrl}\0${modelName}`;
        if (byRoute.has(routeKey)) continue;
        const display = row.display_config;
        const displayName = display !== null && typeof display === "object" && typeof display.display_name === "string" && display.display_name !== ""
          ? display.display_name
          : modelName;
        const contextWindow = contextWindowOf(detail, row);
        const declaredMax = Number(detail.max_tokens);
        // The tenant detail often omits the output cap. Never fall back to the
        // context window: the Anthropic-compatible tenant route rejects a
        // `max_tokens` above its own limit, so 32K (accepted by every route
        // here, and what the native clients send) is the safe default.
        const maxTokens = Number.isFinite(declaredMax) && declaredMax > 0
          ? Math.floor(declaredMax)
          : Math.max(1, Math.min(contextWindow, 32768));
        // The tenant console publishes no reasoning metadata, so the thinking
        // profile is inferred from the model family plus the wire route. An
        // unrecognised model stays a non-reasoning row, exactly as before.
        const thinking = inferEnterpriseThinking({
          api: route.api,
          type: typeof row.custom_model_type === "string" ? row.custom_model_type : undefined,
          names: [modelName, displayName, typeof row.config_name === "string" ? row.config_name : ""],
        });
        byRoute.set(routeKey, {
          wireId: modelName,
          api: route.api,
          baseUrl: route.baseUrl,
          apiKey: decodeEnterpriseKey(config.ak, profile),
          model: {
            // The picker id is display-unique so a tenant-prefixed display name
            // collides with the SOLO `qwen4-max`. The wire id travels
            // separately so the transport still sends `qwen4-max`.
            id: displayName === modelName ? modelName : displayName,
            name: displayName,
            reasoning: thinking !== undefined,
            ...(thinking === undefined
              ? {}
              : {
                  reasoningLevels: [...thinking.levels],
                  ...(thinking.adaptive ? { adaptiveThinking: true } : {}),
                }),
            input: display?.multimodal === true ? ["text", "image"] : ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow,
            maxTokens,
          },
        });
      } catch {
        // Skipped: see above.
      }
    }
  }
  return [...byRoute.values()];
}

/**
 * Resolve the CN enterprise models for the locally signed-in account.
 *
 * Returns an empty list (instead of throwing) when the region is not CN, the
 * account cannot be resolved, the tenant API is unreachable, or the installed
 * Trae client is not readable: the ordinary `trae` provider must keep working
 * in all of those cases.
 */
export async function discoverEnterpriseModels(options = {}) {
  const store = options.store ?? new TraeCredentialStore({ region: "cn", edition: "auto" });
  const credential = await store.resolve();
  if (credential === undefined || regionOfCredential(credential) !== "cn") return [];
  const identity = await resolveTraeIdentity(store.candidates().filter((item) => item.edition === credential.edition), "cn");
  const headers = {
    ...buildTraeCnHeaders(credential, identity, { profile: "model-detail" }),
    Accept: "application/json",
  };
  const base = REGION_GATEWAYS.cn.chat;
  const response = await (options.fetchImpl ?? fetch)(`${base}/api/ide/v1/batch_get_detail_param`, {
    method: "POST",
    headers,
    body: JSON.stringify({ functions: ["solo_agent", "chat_v3"], config_names: null }),
    signal: options.signal ?? AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`enterprise models: HTTP ${response.status}`);
  const payload = await response.json();
  const rawGroups = payload?.function_configs;
  const groups = Array.isArray(rawGroups)
    ? rawGroups
    : rawGroups !== null && typeof rawGroups === "object"
      ? Object.entries(rawGroups).map(([name, group]) => ({ function: name, ...group }))
      : [];
  const hasEnterprise = groups.some((group) => Array.isArray(group?.config_info_list)
    && group.config_info_list.some((row) => row?.config_source === 2
      && row?.config_switch !== false
      && row?.model_detail_list?.[0]?.custom_config?.client_connect === true));
  if (!hasEnterprise) return [];
  // Read the installed client's markers only after the tenant payload proves
  // there is an enterprise model to decrypt; ordinary accounts never pay the
  // DLL scan (nor the CLI's symbol-table read).
  const profile = resolveCredentialProfile(options, firstEnterpriseEnvelope(groups));
  return parseEnterpriseModels(payload, profile);
}

/** First `custom_config.ak` the tenant publishes, used to verify a profile. */
function firstEnterpriseEnvelope(groups) {
  for (const group of groups) {
    if (group === null || typeof group !== "object") continue;
    const list = Array.isArray(group.config_info_list) ? group.config_info_list : [];
    for (const row of list) {
      if (row === null || typeof row !== "object") continue;
      if (row.config_source !== 2 || row.config_switch === false) continue;
      const config = row.model_detail_list?.[0]?.custom_config;
      if (config === null || typeof config !== "object" || config.client_connect !== true) continue;
      if (typeof config.ak === "string" && config.ak.trim() !== "") return config.ak;
    }
  }
  return undefined;
}

/**
 * Envelope key from whichever client is installed: the desktop DLLs first
 * (Windows / macOS), then the Trae CLI's own build constants. Both are read
 * from local client files only; nothing is uploaded.
 */
function resolveCredentialProfile(options, ak) {
  let desktopError;
  try {
    return readNativeCredentialProfile(options);
  } catch (error) {
    desktopError = error;
  }
  try {
    return readCliCredentialProfile({ ...options, ak });
  } catch (error) {
    throw new Error(
      `${desktopError instanceof Error ? desktopError.message : String(desktopError)}; ` +
      `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
