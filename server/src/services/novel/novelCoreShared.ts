export * from "./shared/novelCoreTypes";
export * from "./shared/novelOutputNormalization";
export * from "./shared/novelTextHeuristics";

export function logPipelineInfo(message: string, meta?: Record<string, unknown>) {
  if (meta) {
    console.info(`[pipeline] ${message}`, meta);
    return;
  }
  console.info(`[pipeline] ${message}`);
}

export function logPipelineWarn(message: string, meta?: Record<string, unknown>) {
  if (meta) {
    console.warn(`[pipeline] ${message}`, meta);
    return;
  }
  console.warn(`[pipeline] ${message}`);
}

export function logPipelineError(message: string, meta?: Record<string, unknown>) {
  if (meta) {
    console.error(`[pipeline] ${message}`, meta);
    return;
  }
  console.error(`[pipeline] ${message}`);
}
