import initSqlJs from 'sql.js';
import { sqljsWasmBase64 } from './generated/embedded.mjs';

// sql.js is SQLite compiled to WebAssembly — a pure JS/WASM engine with no
// native addon, so the whole server can be bundled into a single portable
// executable. The wasm bytes are passed in directly (embedded at build time) so
// sql.js never touches the filesystem or node_modules — required for the
// single-binary build. A static import (not createRequire) keeps it visible to
// Bun's bundler so it gets embedded in the compiled binary.
//
// Shared by the temporary report cache (database.mts) and the persistent
// snapshot store (snapshot.mts) so the wasm module is only instantiated once.
// biome-ignore lint/suspicious/noExplicitAny: sql.js static is untyped here.
export const SQL: any = await initSqlJs({
  wasmBinary: Buffer.from(sqljsWasmBase64, 'base64'),
});
