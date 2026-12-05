#!/usr/bin/env bun
/**
 * Pin the installed Transformers source to CM's text-only WASM runtime.
 * Its stock Node bundle excludes WASM, while its browser bundle excludes
 * filesystem caching. Use the source entry with the Node-capable web runtime.
 * Unknown versions, changed source, and incomplete patches fail installation.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const transformersDir = join(root, "node_modules", "@huggingface", "transformers");
const transformerVersion = "4.3.2";
// This prerelease is the maintained upstream package's deliberate runtime pin.
const ortVersion = "1.31.0-dev.20260914-8d85527a0";
const hash = (text) => createHash("sha256").update(text).digest("hex");

function replaceOnce(source, before, after) {
  const index = source.indexOf(before);
  if (index < 0 || source.indexOf(before, index + before.length) !== -1) {
    throw new Error("Expected exactly one upstream patch target; refusing an incomplete patch");
  }
  return source.slice(0, index) + after + source.slice(index + before.length);
}

function prepareSource(relativePath, originalHash, patchedHash, transform) {
  const file = join(transformersDir, relativePath);
  const original = readFileSync(file, "utf8");
  const currentHash = hash(original);
  if (currentHash === patchedHash) return { file, original, updated: original };
  if (currentHash !== originalHash) {
    throw new Error(`${relativePath}: unrecognized source for Transformers ${transformerVersion}; reinstall the locked dependencies`);
  }
  const updated = transform(original);
  if (hash(updated) !== patchedHash) throw new Error(`${relativePath}: patch verification failed`);
  return { file, original, updated };
}

const packagePath = join(transformersDir, "package.json");
const originalPackage = readFileSync(packagePath, "utf8");
const manifest = JSON.parse(originalPackage);
const ortManifest = JSON.parse(readFileSync(join(root, "node_modules", "onnxruntime-web", "package.json"), "utf8"));
if (manifest.version !== transformerVersion || ortManifest.version !== ortVersion) {
  throw new Error(`Unsupported embedding dependency versions; expected Transformers ${transformerVersion} and ONNX Web ${ortVersion}`);
}
const nodeImport = manifest.exports?.node?.import;
if (!nodeImport || !["./dist/transformers.node.mjs", "./src/transformers.js"].includes(nodeImport.default)) {
  throw new Error("Unrecognized Transformers Node ESM export; refusing to select an unpatched runtime");
}
nodeImport.default = "./src/transformers.js";

// Validate every input and output before mutating any dependency file.
const changes = [
  prepareSource(
    "src/tokenization_utils.js",
    "8a61ccb4da1cc1cf5655d808b19662308bd4770945218286cd9c25928256ecba",
    "3d5b9ff5a2b7689cc02ea6c7b88c919137e6319f73c13668843d3027c36f8467",
    source => replaceOnce(source, "get_tokenizer_files(pretrained_model_name_or_path);",
      "get_tokenizer_files(pretrained_model_name_or_path, options);"),
  ),
  // Discovery chooses pipelines' tokenizers and processors before loading
  // weights. Carry the same offline, revision and cache options through
  // the registry's config and metadata reads, including progress totals.
  prepareSource(
    "src/pipelines.js",
    "79914461be74f6468328e7cf50a171484b3805f9b186dc2b39a2fb32867bbb31",
    "7232439ef8efd4151c1b01447b9aec13774a2277b7195ddaa663f0129c0d7c66",
    (source) => {
      source = replaceOnce(source,
        "const expected_files = await get_pipeline_files(task, model, {\n        device,",
        "const discoveryOptions = { cache_dir, local_files_only, revision };\n    const expected_files = await get_pipeline_files(task, model, {\n        ...discoveryOptions,\n        config,\n        device,");
      return replaceOnce(source,
        "get_file_metadata(model, file)",
        "get_file_metadata(model, file, discoveryOptions)");
    },
  ),
  prepareSource(
    "src/utils/model_registry/get_files.js",
    "ae3cac79c24e5b52bfa48d89e08a2dec7e11c36f921c526a9a182b002ca5012b",
    "3df4c1a3f1bd3b0119b0492659ebf119f162eb4b9b5274e5b298b8331ad33b1f",
    (source) => {
      source = replaceOnce(source,
        "        include_processor = true,\n",
        "        include_processor = true,\n        ...pretrainedOptions\n");
      source = replaceOnce(source,
        "get_model_files(modelId, { config,",
        "get_model_files(modelId, { ...pretrainedOptions, config,");
      source = replaceOnce(source,
        "get_tokenizer_files(modelId);",
        "get_tokenizer_files(modelId, pretrainedOptions);");
      return replaceOnce(source,
        "get_processor_files(modelId);",
        "get_processor_files(modelId, pretrainedOptions);");
    },
  ),
  prepareSource(
    "src/utils/model_registry/get_model_files.js",
    "25e8d057bc95905b40ad5405c5cc0d803f6078e4f8fdda95e7aa1802f36170c5",
    "c07523cec4c7b03a710a9614fe82caedad3b70ee076ffa39b017c2dc5b00bf93",
    (source) => {
      source = replaceOnce(source,
        "model_file_name = null } = {},",
        "model_file_name = null, ...pretrainedOptions } = {},");
      return replaceOnce(source,
        "get_config(modelId, { config });",
        "get_config(modelId, { ...pretrainedOptions, config });");
    },
  ),
  prepareSource(
    "src/utils/model_registry/get_tokenizer_files.js",
    "ab2ec7d5352465cd161244f7a4586d83da2bcab5119500c4687195e0c2bc55bc",
    "020b5a80717b90871e5d4b6caf807fe31e147bc966abc41823e7125f8714fcaa",
    (source) => {
      source = replaceOnce(source,
        "get_tokenizer_files(modelId) {",
        "get_tokenizer_files(modelId, options = {}) {");
      return replaceOnce(source,
        "'tokenizer_config.json', {}",
        "'tokenizer_config.json', options");
    },
  ),
  prepareSource(
    "src/utils/model_registry/get_processor_files.js",
    "195fc09f90e747a1f8a5f38b7dc34872920e815b7269b07cebd85a0ae92af9c0",
    "9769e90fc3ed12f65946e9347b5046491c674013067ad7ba1feee8ea83230ec3",
    (source) => {
      source = replaceOnce(source,
        "get_processor_files(modelId) {",
        "get_processor_files(modelId, options = {}) {");
      return replaceOnce(source,
        "IMAGE_PROCESSOR_NAME, {}",
        "IMAGE_PROCESSOR_NAME, options");
    },
  ),
  prepareSource(
    "src/backends/onnx.js",
    "b3956d30ca190ca25379c5a1a3e878427571c66a20c8ca4de120448ec207f7e4",
    "665ea2e5ed1d88241aacd7addbc7be24e17e2f2e81975b07e248a9c0d723e6c4",
    (source) => {
      source = replaceOnce(source,
        "// NOTE: Import order matters here. We need to import `onnxruntime-node` before `onnxruntime-web`.\nimport ONNX_NODE from './onnx-node.js';\nimport * as ONNX_WEB from 'onnxruntime-web/webgpu';",
        "// cass-memory uses text-only WASM with Node filesystem support in source and compiled builds.\nimport * as ONNX_WEB from 'onnxruntime-web';");
      const selectionStart = source.indexOf("const supportedDevices = [];");
      const selectionEnd = source.indexOf("/**\n * Get the list of devices supported", selectionStart);
      if (selectionStart < 0 || selectionEnd < 0) throw new Error("Missing upstream runtime selection block");
      source = source.slice(0, selectionStart)
        + "const supportedDevices = ['wasm'];\n\n/** @type {ONNXExecutionProviders[]} */\nconst defaultDevices = ['wasm'];\nconst ONNX = ONNX_WEB;\n\n"
        + source.slice(selectionEnd);
      source = replaceOnce(source,
        "    const session = await (apis.IS_WEB_ENV ? (webInitChain = webInitChain.then(load)) : load());",
        "    const pending = webInitChain.then(load);\n    webInitChain = pending.catch(() => {});\n    const session = await pending;");
      return replaceOnce(source,
        "    return apis.IS_WEB_ENV ? (webInferenceChain = webInferenceChain.then(run)) : run();",
        "    const pending = webInferenceChain.then(run);\n    webInferenceChain = pending.catch(() => {});\n    return pending;");
    },
  ),
  prepareSource(
    "src/utils/image.js",
    "ad67ad4c0dcd2761679ca083a725e961a163e9146b2d3da03d97b1667b12d959",
    "8e5e62a96b9bf0b366a610e1e38770349a69b6ddeb5ca087e45c45bde2a4d98f",
    (source) => replaceOnce(source, "import sharp from 'sharp';",
      "const sharp = () => {\n    throw new Error('Image processing is unavailable: cass-memory includes only text embedding pipelines.');\n};"),
  ),
  { file: packagePath, original: originalPackage, updated: JSON.stringify(manifest, null, 2) + "\n" },
];

let changed = 0;
for (const { file, original, updated } of changes) {
  if (original === updated) continue;
  // Atomic replacement also prevents modifying Bun's hard-linked package cache.
  const temporary = `${file}.cm-${process.pid}.tmp`;
  writeFileSync(temporary, updated, { flag: "wx" });
  renameSync(temporary, file);
  changed++;
}
console.log(`[patch-standalone-deps] Verified Transformers ${transformerVersion} text-only WASM runtime (${changed} files updated)`);
