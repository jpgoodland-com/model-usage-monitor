// Registry of supported AI harnesses (coding agents) and inference tools.
//
// Harnesses are detected + read through ccusage, which parses their local
// session logs (`ccusage <agent> daily --json`). Only Claude and Antigravity
// expose account limits/quota endpoints; the rest are usage-only panels.
//
// Inference tools are detected by probing candidate loopback URLs with
// distinguishing endpoints, then read for served/loaded models.
//
// `core: true` entries are always enabled and cannot be turned off.

export const HARNESS_REGISTRY = [
  { id: 'claude', name: 'Claude Code', core: true },
  { id: 'antigravity', name: 'Antigravity', core: true },
  { id: 'codex', name: 'Codex CLI' },
  { id: 'gemini', name: 'Gemini CLI' },
  { id: 'hermes', name: 'Hermes' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'cline', name: 'Cline' },
  { id: 'goose', name: 'Goose' },
  { id: 'amp', name: 'Amp' },
  { id: 'droid', name: 'Droid (Factory)' },
  { id: 'copilot', name: 'Copilot CLI' },
  { id: 'kimi', name: 'Kimi Code' },
  { id: 'qwen', name: 'Qwen Code' },
  { id: 'grok', name: 'Grok Build' },
  { id: 'pi', name: 'Pi' },
  { id: 'openclaw', name: 'OpenClaw' },
  { id: 'dsh', name: 'DeepSeek Harness' },
];

export const INFERENCE_REGISTRY = [
  { id: 'splash', name: 'Splash', core: true, kind: 'splash', urls: ['http://127.0.0.1:8000'] },
  { id: 'ollama', name: 'Ollama', kind: 'ollama', urls: ['http://127.0.0.1:11434'] },
  { id: 'lmstudio', name: 'LM Studio', kind: 'openai', urls: ['http://127.0.0.1:1234'] },
  { id: 'vllm', name: 'vLLM', kind: 'openai', urls: ['http://127.0.0.1:8000', 'http://127.0.0.1:8001'] },
  { id: 'llamacpp', name: 'llama.cpp', kind: 'llamacpp', urls: ['http://127.0.0.1:8080', 'http://127.0.0.1:8081'] },
  { id: 'jan', name: 'Jan', kind: 'openai', urls: ['http://127.0.0.1:1337'] },
];

export const CORE_HARNESSES = HARNESS_REGISTRY.filter((h) => h.core).map((h) => h.id);
export const CORE_INFERENCE = INFERENCE_REGISTRY.filter((i) => i.core).map((i) => i.id);

export const DEFAULT_PROVIDERS = {
  harnesses: [...CORE_HARNESSES],
  inference: [...CORE_INFERENCE],
};

export function harnessById(id) {
  return HARNESS_REGISTRY.find((h) => h.id === id) || null;
}

export function inferenceById(id) {
  return INFERENCE_REGISTRY.find((i) => i.id === id) || null;
}

export function isValidProviderSelection(selection) {
  if (!selection || typeof selection !== 'object') return false;
  const okHarness = Array.isArray(selection.harnesses) && selection.harnesses.every((id) => HARNESS_REGISTRY.some((h) => h.id === id));
  const okInference = Array.isArray(selection.inference) && selection.inference.every((id) => INFERENCE_REGISTRY.some((i) => i.id === id));
  return okHarness && okInference;
}