import { useEffect, useState } from "react";
import { useFirstShow } from "./useFirstShow";

export const PANEL_IDLE_RELEASE_MS = 5 * 60_000;

export function usePanelContent() {
  const shown = useFirstShow();
  const [released, setReleased] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hidden: boolean | undefined;
    const update = () => {
      if (hidden === document.hidden) return;
      hidden = document.hidden;
      clearTimeout(timer);
      if (hidden) {
        timer = setTimeout(() => {
          if (document.hidden) setReleased(true);
        }, PANEL_IDLE_RELEASE_MS);
      } else {
        setReleased(false);
      }
    };
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  return { contentMounted: shown && !released, rangesReleased: released };
}
