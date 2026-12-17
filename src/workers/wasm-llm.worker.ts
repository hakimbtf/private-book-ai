import { pipeline, TextStreamer } from "@huggingface/transformers";

type WorkerRequest =
  | { type: "load"; modelId: string; dtype?: "q4" | "q8" }
  | {
      type: "generate";
      requestId: string;
      messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
      maxNewTokens?: number;
    }
  | { type: "unload" };

type TextGenerationPipeline = Awaited<ReturnType<typeof pipeline<"text-generation">>>;

let generator: TextGenerationPipeline | null = null;
let loadedModelId: string | null = null;

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const data = event.data;

  if (data.type === "unload") {
    generator = null;
    loadedModelId = null;
    self.postMessage({ type: "unloaded" });
    return;
  }

  if (data.type === "load") {
    try {
      if (generator && loadedModelId === data.modelId) {
        self.postMessage({ type: "loaded", modelId: data.modelId });
        return;
      }

      self.postMessage({
        type: "progress",
        text: `Downloading ${data.modelId} (CPU/WASM mode — zero GPU lockup)...`,
        progress: 0.05,
      });

      const fileProgress = new Map<string, number>();

      generator = await pipeline("text-generation", data.modelId, {
        device: "wasm",
        dtype: data.dtype ?? "q4",
        progress_callback: (info: {
          status?: string;
          file?: string;
          progress?: number;
        }) => {
          if (info.file && typeof info.progress === "number") {
            fileProgress.set(info.file, info.progress);
            const avg =
              Array.from(fileProgress.values()).reduce((a, b) => a + b, 0) /
              fileProgress.size;
            self.postMessage({
              type: "progress",
              text: `Loading ${info.file} (${Math.round(avg)}%)`,
              progress: avg / 100,
            });
          } else if (info.status) {
            self.postMessage({
              type: "progress",
              text: `Preparing local CPU model (${info.status})...`,
            });
          }
        },
      });

      loadedModelId = data.modelId;
      self.postMessage({ type: "loaded", modelId: data.modelId });
    } catch (err) {
      self.postMessage({
        type: "error",
        error: err instanceof Error ? err.message : "Failed to load CPU model.",
      });
    }
    return;
  }

  if (data.type === "generate") {
    if (!generator) {
      self.postMessage({
        type: "gen-error",
        requestId: data.requestId,
        error: "CPU model is not loaded.",
      });
      return;
    }

    try {
      let accumulated = "";
      const streamer = new TextStreamer(generator.tokenizer, {
        skip_prompt: true,
        skip_special_tokens: true,
        callback_function: (tokenText: string) => {
          accumulated += tokenText;
          self.postMessage({
            type: "token",
            requestId: data.requestId,
            text: accumulated,
          });
        },
      });

      const output = await generator(data.messages, {
        max_new_tokens: data.maxNewTokens ?? 280,
        temperature: 0.2,
        do_sample: true,
        streamer,
      });

      // Fallback extraction if streamer emitted nothing
      if (!accumulated && Array.isArray(output) && output[0]?.generated_text) {
        const gen = output[0].generated_text;
        if (Array.isArray(gen)) {
          const last = gen[gen.length - 1] as { content?: string } | undefined;
          accumulated = last?.content ?? "";
        } else if (typeof gen === "string") {
          accumulated = gen;
        }
      }

      self.postMessage({
        type: "done",
        requestId: data.requestId,
        text: accumulated.trim(),
      });
    } catch (err) {
      self.postMessage({
        type: "gen-error",
        requestId: data.requestId,
        error: err instanceof Error ? err.message : "Generation failed.",
      });
    }
  }
};
