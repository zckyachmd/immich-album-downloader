import type { AppConfig } from "./config";
import { cancellationToken } from "./cancellation";
import { resolveImmichClient } from "../immich/client";
import { transferOriginal, type TransferOptions, type TransferReceipt } from "./atomicTransfer";

type AssetTransferOptions = Omit<TransferOptions, "timeoutMs" | "maxRetries">;

export async function transferAsset(
  config: AppConfig,
  assetId: string,
  destPath: string,
  retries = config.maxRetries,
  options: AssetTransferOptions = {}
): Promise<TransferReceipt> {
  cancellationToken.throwIfCancelled();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const unsubscribe = cancellationToken.onCancel(cancel);
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  try {
    const client = await resolveImmichClient(config);
    cancellationToken.throwIfCancelled();
    return await transferOriginal(
      (signal) => client.openOriginal(assetId, signal),
      destPath,
      {
        ...options,
        timeoutMs: config.downloadTimeout,
        maxRetries: retries,
        signal: controller.signal,
      }
    );
  } finally {
    unsubscribe();
    options.signal?.removeEventListener("abort", cancel);
  }
}

/** Boolean-compatible legacy export; new code uses the byte/digest receipt. */
export async function downloadAssetById(
  config: AppConfig, assetId: string, destPath: string, retries = config.maxRetries
): Promise<boolean> {
  await transferAsset(config, assetId, destPath, retries);
  return true;
}
