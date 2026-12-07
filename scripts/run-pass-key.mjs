#!/usr/bin/env node
// The Run pass key (credential vault design §5.1). The API signs passes with it; the credential host gets only the
// public key this prints.
//
//   openssl rand -base64 32 > secrets/run-pass-key      # once; mode 0400, like the vault key
//   node scripts/run-pass-key.mjs secrets/run-pass-key  # prints AEEIS_RUN_PASS_PUBLIC_KEY for the credential host
//
// The API reads the key from AEEIS_RUN_PASS_KEY_FILE. Its startup line `aeeis-credential-host-api/1` shows the same
// public key.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [file] = process.argv.slice(2);
if (!file) { console.error('Usage: node scripts/run-pass-key.mjs <key file>'); process.exit(2); }
const { parseRunPassSeed, RunPassSigner } = await import(join(root, 'dist', 'run-pass.js'));
console.log(`AEEIS_RUN_PASS_PUBLIC_KEY=${new RunPassSigner(parseRunPassSeed(readFileSync(file, 'utf8'))).publicKeyBase64()}`);
