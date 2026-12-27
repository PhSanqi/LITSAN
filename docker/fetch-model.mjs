#!/usr/bin/env node
// Build-time download of the local embedding model, pinned by revision and SHA-256.
// usage: node docker/fetch-model.mjs <models-root>
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const MODEL = "Xenova/multilingual-e5-small";
const REVISION = "761b726dd34fb83930e26aab4e9ac3899aa1fa78";
const FILES = {
  "config.json": "cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1",
  "tokenizer.json": "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
  "tokenizer_config.json": "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b",
  "onnx/model_quantized.onnx": "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193"
};
const root = process.argv[2];
if (!root) throw new Error("usage: fetch-model.mjs <models-root>");
const base = process.env.LITSAN_MODEL_BASE_URL || `https://huggingface.co/${MODEL}/resolve/${REVISION}`;

for (const [file, sha256] of Object.entries(FILES)) {
  let body;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${base}/${file}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      body = Buffer.from(await response.arrayBuffer());
      break;
    } catch (error) {
      if (attempt >= 3) throw new Error(`download ${file} failed: ${error.message}`);
      await new Promise((done) => setTimeout(done, 1000 * attempt));
    }
  }
  const actual = createHash("sha256").update(body).digest("hex");
  if (actual !== sha256) throw new Error(`${file}: sha256 ${actual} != ${sha256}`);
  const target = join(root, MODEL, file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body);
  console.log(`model ${file} ${body.length} bytes sha256 ok`);
}
