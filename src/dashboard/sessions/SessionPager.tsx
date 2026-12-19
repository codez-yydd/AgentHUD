import { useI18n } from "../../i18n";

export const PICK_SIZE = 6;

export function SessionPager({ page, pages, onChange }: {
  page: number; pages: number; onChange: (page: number) => void;
}) {
  const { t } = useI18n();
  if (pages <= 1) return null;
  return (
    <div className="db-pager">
      <button type="button" className="db-btn db-btn--sm" aria-label={t("dashboard.logs.pagePrev")}
        disabled={page === 0} onClick={() => onChange(page - 1)}>‹</button>
      <span className="db-pager__info num">
        {t("dashboard.logs.pageInfo", { page: page + 1, total: pages })}
      </span>
      <button type="button" className="db-btn db-btn--sm" aria-label={t("dashboard.logs.pageNext")}
        disabled={page + 1 >= pages} onClick={() => onChange(page + 1)}>›</button>
    </div>
  );
}
