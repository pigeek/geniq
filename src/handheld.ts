import { useSyncExternalStore } from "react";

const TOUCH = "(any-pointer: coarse)";
const MOUSE = "(any-pointer: fine)";

/** Phones are at most about 440 CSS pixels across their short side, laptops at least about 540. */
const PHONE_SHORT_SIDE = 500;

/**
 * A phone, or a tablet without a mouse. The editor needs a mouse: channels are dragged and the grid zooms with the wheel.
 * The screen's size counts too, because a phone with a stylus says it has a fine pointer.
 */
function isHandheld(): boolean {
  if (!matchMedia(TOUCH).matches) return false;
  return !matchMedia(MOUSE).matches || Math.min(screen.width, screen.height) < PHONE_SHORT_SIDE;
}

function onPointersChanged(changed: () => void): () => void {
  const queries = [matchMedia(TOUCH), matchMedia(MOUSE)];
  for (const query of queries) query.addEventListener("change", changed);
  return () => {
    for (const query of queries) query.removeEventListener("change", changed);
  };
}

/** `isHandheld`, kept up to date when a mouse or a keyboard with a trackpad is connected. */
export function useIsHandheld(): boolean {
  return useSyncExternalStore(onPointersChanged, isHandheld);
}
