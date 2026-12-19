export const SPACE_HOLD_THRESHOLD_MS = 180;

export type SpaceHoldPhase = "idle" | "arming" | "holding";

export type SpaceHoldAction =
  | "none"
  | "schedule-hold"
  | "cancel-and-insert-space"
  | "start-hold"
  | "end-hold"
  | "cancel-silent";

export interface SpaceKeyMeta {
  key: string;
  code: string;
  repeat: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing: boolean;
}

export function isPlainSpaceKey(meta: SpaceKeyMeta): boolean {
  if (meta.ctrlKey || meta.metaKey || meta.altKey || meta.isComposing) {
    return false;
  }
  return meta.code === "Space" || meta.key === " ";
}

/**
 * Pure state machine separating quick Space taps (and fast touch-typing rollover)
 * from press-and-hold live dictation.
 */
export function transitionSpaceKeyDown(
  phase: SpaceHoldPhase,
  meta: SpaceKeyMeta,
): { phase: SpaceHoldPhase; action: SpaceHoldAction; preventDefault: boolean } {
  if (isPlainSpaceKey(meta)) {
    if (meta.repeat) {
      return {
        phase,
        action: "none",
        preventDefault: phase !== "idle",
      };
    }
    if (phase === "idle") {
      return { phase: "arming", action: "schedule-hold", preventDefault: true };
    }
    return { phase, action: "none", preventDefault: true };
  }

  // Fast key rollover: user struck the next key before lifting Space -> emit the space first.
  const isStandaloneModifier =
    meta.key === "Shift" ||
    meta.key === "Control" ||
    meta.key === "Alt" ||
    meta.key === "Meta" ||
    meta.key === "CapsLock";

  if (phase === "arming" && !isStandaloneModifier) {
    return {
      phase: "idle",
      action: "cancel-and-insert-space",
      preventDefault: false,
    };
  }

  return { phase, action: "none", preventDefault: false };
}

export function transitionSpaceHoldTimer(
  phase: SpaceHoldPhase,
): { phase: SpaceHoldPhase; action: SpaceHoldAction } {
  if (phase === "arming") {
    return { phase: "holding", action: "start-hold" };
  }
  return { phase, action: "none" };
}

export function transitionSpaceKeyUp(
  phase: SpaceHoldPhase,
  meta: Pick<SpaceKeyMeta, "key" | "code">,
): { phase: SpaceHoldPhase; action: SpaceHoldAction; preventDefault: boolean } {
  if (meta.code !== "Space" && meta.key !== " ") {
    return { phase, action: "none", preventDefault: false };
  }
  if (phase === "arming") {
    return { phase: "idle", action: "cancel-and-insert-space", preventDefault: true };
  }
  if (phase === "holding") {
    return { phase: "idle", action: "end-hold", preventDefault: true };
  }
  return { phase: "idle", action: "none", preventDefault: false };
}

export function transitionSpaceAbort(
  phase: SpaceHoldPhase,
): { phase: SpaceHoldPhase; action: SpaceHoldAction } {
  if (phase === "holding") {
    return { phase: "idle", action: "end-hold" };
  }
  if (phase === "arming") {
    return { phase: "idle", action: "cancel-silent" };
  }
  return { phase: "idle", action: "none" };
}
