import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "./i18n";

// Fixed public destination. No CLI host, login or other account data in the URL.
const settings = "https://github.com/settings/copilot";

export function CopilotUsageLink({ className }: { className: string }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={className}
      title={t("stats.copilotQuota.browserAccount")}
      onClick={() => void openUrl(settings).catch(() =>
        window.open(settings, "_blank", "noopener,noreferrer")
      )}
    >
      {t("stats.copilotQuota.openUsage")} <span aria-hidden>↗</span>
    </button>
  );
}
