import type { AiProvider } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";

/** Fixed provider endpoints; credentials are never sent to a caller-supplied URL or through a redirect. */
export async function validateAiApiKey(
  provider: AiProvider,
  key: string,
  request: typeof fetch = fetch,
) {
  if (provider === "github") throw unprocessable("Copilot requires verification in the selected execution environment.", { code: "copilot_environment_required" });
  const endpoints = {
    anthropic: "https://api.anthropic.com/v1/models?limit=1",
    openai: "https://api.openai.com/v1/models",
    openrouter: "https://openrouter.ai/api/v1/key",
    xai: "https://api.x.ai/v1/models",
    google: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
  };
  let response: Response;
  try {
    response = await request(endpoints[provider], {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers:
        provider === "google" ? { "x-goog-api-key": key } : provider === "anthropic"
          ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
          : { Authorization: `Bearer ${key}` },
    });
  } catch {
    throw unprocessable("Could not verify the account. Try again.", { code: "ai_connection_verification_failed" });
  }
  await response.body?.cancel();
  if (!response.ok)
    throw unprocessable(
      response.status === 401 || response.status === 403
        ? "The provider rejected this API key."
        : "The provider could not verify this account. Try again.",
      { code: response.status === 401 || response.status === 403 ? "ai_connection_api_key_rejected" : "ai_connection_verification_failed" },
    );
}

/** Check the selected key's model catalog without starting a billable turn. */
export async function aiApiKeySupportsModel(provider: AiProvider, key: string, model: string) {
  const modelPath = encodeURIComponent(model);
  const endpoints = {
    anthropic: `https://api.anthropic.com/v1/models/${modelPath}`,
    openai: `https://api.openai.com/v1/models/${modelPath}`,
    openrouter: "https://openrouter.ai/api/v1/models/user",
    xai: "https://api.x.ai/v1/models",
  };
  if (provider === "github" || provider === "google") return false;
  const response = await fetch(endpoints[provider], {
    redirect: "error",
    signal: AbortSignal.timeout(3000),
    headers: provider === "anthropic"
      ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
      : { Authorization: `Bearer ${key}` },
  });
  if (!response.ok || provider === "anthropic" || provider === "openai") {
    await response.body?.cancel();
    return response.ok;
  }
  const id = provider === "openrouter" ? model.replace(/^openrouter\//, "") : model;
  const catalog = await response.json() as { data?: { id?: string }[] };
  return Array.isArray(catalog.data) && catalog.data.some((entry) => entry?.id === id);
}
