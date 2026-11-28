export type AppUpdateInstallMode = "restart" | "onQuit";
export interface AppUpdateState {
  status: "idle" | "checking" | "current" | "available" | "downloading" | "downloaded" | "installing" | "manual" | "development" | "error";
  version?: string;
  percent?: number;
  staging?: boolean;
  checkedAt?: string;
  installMode?: AppUpdateInstallMode;
  restartAt?: number;
  retryDownload?: boolean;
  message?: string;
  manualReason?: "signature" | "feed";
}

export const updateRestartDelay = 20_000;

export function canCheckUpdate(state: AppUpdateState): boolean {
  return !["checking", "downloading", "downloaded", "installing"].includes(state.status);
}

export function canDownloadUpdate(state: AppUpdateState, version: unknown): boolean {
  return !!state.version && (version === undefined || version === state.version)
    && (state.status === "available" || (state.status === "error" && !!state.retryDownload));
}

export function downloadReady(state: AppUpdateState, version: string, now: number): AppUpdateState {
  if (state.status !== "downloading") return state;
  return { ...state, status: "downloaded", version, percent: 100,
    restartAt: state.installMode === "restart" ? now + updateRestartDelay : undefined };
}

export function deferRestart(state: AppUpdateState, version: unknown): AppUpdateState {
  if (state.status !== "downloaded" || state.version !== version || state.restartAt === undefined) return state;
  return { ...state, installMode: "onQuit", restartAt: undefined };
}

export function updateFailed(state: AppUpdateState, message: string): AppUpdateState {
  if (!["checking", "downloading"].includes(state.status)) return state;
  return { ...state, status: "error", message, retryDownload: state.status === "downloading" };
}

export function blocksCliUpgrade(state: AppUpdateState): boolean {
  return state.status === "downloading" || state.status === "installing" || state.restartAt !== undefined;
}
