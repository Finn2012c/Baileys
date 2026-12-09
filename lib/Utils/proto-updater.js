import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractProtoFromWhatsAppWeb } from './proto-extract.js';

const execFileAsync = promisify(execFile);
const BAILEYS_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WA_PROTO_DIR = path.join(BAILEYS_ROOT, 'WAProto');
const PROTO_PATH = path.join(WA_PROTO_DIR, 'WAProto.proto');
const GENERATED_FILES = ['index.js', 'index.d.ts'];

function parseProtoVersion(schema) {
  return schema.match(/WhatsApp Version:\s*([0-9.]+)/i)?.[1] || null;
}

async function getLocalProtoVersion() {
  const schema = await readFile(PROTO_PATH, 'utf8').catch(() => '');
  return parseProtoVersion(schema) || 'unbekannt';
}

/** Extract WAProto from WhatsApp Web and regenerate the vendored Baileys statics. */
export async function updateBundledProto() {
  const originalProto = await readFile(PROTO_PATH, 'utf8').catch(() => '');
  const originalGenerated = new Map();

  try {
    const { version, proto } = await extractProtoFromWhatsAppWeb();
    if (
      !/^2\.3000\.\d+$/.test(version || '') ||
      parseProtoVersion(proto) !== version ||
      !proto.includes('syntax = "proto3";') ||
      (proto.match(/\bmessage /g) || []).length < 100
    ) {
      throw new Error('WhatsApp-Web-Extraktion lieferte ein ungültiges Protobuf-Schema.');
    }

    if (proto === originalProto) {
      console.log(`WAProto ist aktuell (direkt aus WhatsApp Web): ${version}`);
      return version;
    }

    for (const file of GENERATED_FILES) {
      originalGenerated.set(
        file,
        await readFile(path.join(WA_PROTO_DIR, file), 'utf8').catch(() => null),
      );
    }

    await writeFile(PROTO_PATH, proto, 'utf8');
    await execFileAsync('sh', ['GenerateStatics.sh'], {
      cwd: WA_PROTO_DIR,
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
    });

    const generatedJs = await readFile(path.join(WA_PROTO_DIR, 'index.js'), 'utf8');
    const generatedTypes = await readFile(path.join(WA_PROTO_DIR, 'index.d.ts'), 'utf8');
    if (!generatedJs.includes('export const proto =') || !generatedTypes.includes('proto')) {
      throw new Error('Die generierten Baileys-Protobuf-Dateien sind ungültig.');
    }

    console.log(`WAProto aus WhatsApp Web aktualisiert: ${version} (WAProto.proto, index.js, index.d.ts)`);
    return version;
  } catch (error) {
    if (originalProto) await writeFile(PROTO_PATH, originalProto, 'utf8').catch(() => {});
    for (const [file, contents] of originalGenerated) {
      if (contents !== null) {
        await writeFile(path.join(WA_PROTO_DIR, file), contents, 'utf8').catch(() => {});
      }
    }

    const localVersion = parseProtoVersion(originalProto) || await getLocalProtoVersion();
    console.warn(
      `WAProto-Extraktion aus WhatsApp Web fehlgeschlagen; lokale Version ${localVersion} bleibt aktiv: ${error.message}`,
    );
    return localVersion;
  }
}
