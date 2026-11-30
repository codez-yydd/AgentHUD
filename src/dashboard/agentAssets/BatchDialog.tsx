/**
 * 「Agent 与 Skill」页批量操作弹层（全部上传 / 全部下载 / 全部安装统一三阶段）：
 * 阶段 1（准备 & 确认）：
 *   - upload：逐项 planAgentAssetExport + packAgentAsset 建立指纹基线并预查同名远端资源；
 *     预检失败项不进入执行队列并在确认页单独列出；含敏感字段必须勾选确认
 *   - download：跨分页拉取当前远端筛选下的全部可导出资源，选目标目录（须绝对路径）
 *   - install：跨分页拉取全部可安装资源，选目标作用域 / 项目根（须绝对路径）/ 是否覆盖
 * 阶段 2（串行执行）：
 *   - 逐项串行，进度条 + 第 i / n 项，可取消（当前项做完后停止；重试时取消保留已有失败记录），
 *     单项失败不中断；upload 重新 pack 并校验与阶段 1 基线逐字节指纹一致才上传，且复用 requestId
 * 阶段 3（结果汇总）：
 *   - 成功 / 跳过 / 失败计数 + 按「失败 → 跳过 → 成功」排序的逐项明细（含 backup_dir 与 warnings）
 *     + 仅重试失败项（排除预检失败与内容已修改项）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { AlertBanner } from "../../layout";
import {
  exportAgentAssetBundleToDisk,
  fetchAgentAssetBundle,
  installAgentAssetBundle,
  listRemoteAgentAssets,
  packAgentAsset,
  planAgentAssetExport,
  updateRemoteAgentAsset,
  uploadAgentAsset,
} from "../../api";
import type {
  AssetBundle,
  AssetErrorInfo,
  AssetKind,
  AssetScope,
  CapabilityEntry,
  DiscoveredAsset,
  ExportPlan,
  RemoteAsset,
} from "../../api";
import { Modal } from "./Modal";
import {
  actionErrorText,
  dimText,
  errorText,
  findRemoteMatches,
  inputClass,
  installableScopes,
  installBlockedByFormat,
  isAbsolutePath,
  isRemoteExportable,
  kindLabel,
  newRequestId,
  numberDetail,
  PROJECT_DATALIST_ID,
  SCOPE_ORDER,
  scopeLabel,
  toAssetError,
  toolDisplayName,
  toolUnverified,
} from "./shared";

export type BatchMode = "upload" | "download" | "install";

export interface BatchRemoteFilter {
  tool?: string;
  kind?: AssetKind;
  scope?: AssetScope;
  q?: string;
}

export interface BatchLocalScopeContext {
  tool: string;
  kind: AssetKind;
  scope: AssetScope;
  query: string;
}

type BatchPhase = "preparing" | "confirm" | "running" | "result";
type ItemStatus = "success" | "skipped" | "failed";

/** 阶段 1 pack 建立的逐字节指纹与文件清单基线，供阶段 2 上传前核对内容未被篡改。 */
interface UploadBaseline {
  bundleSha256: string;
  manifestSha256: string;
  files: { path: string; size: number; sha256: string }[];
}

interface UploadPrepItem {
  asset: DiscoveredAsset;
  /** 契约 §8.6 幂等键：阶段 1 生成，整个弹层内首次上传与失败重试一律复用。 */
  requestId: string;
  plan: ExportPlan | null;
  baseline: UploadBaseline | null;
  planError: AssetErrorInfo | null;
  /** 阶段 1 预查的同名远端资源数（null 表示查询失败，不影响执行）。 */
  matchCount: number | null;
}

interface BatchItemResult {
  key: string;
  tool: string;
  displayName: string;
  nativeId: string;
  status: ItemStatus;
  detail: string;
  warnings: string[];
  backupDir: string | null;
  /** 是否允许在结果页走「仅重试失败项」（阶段 1 预检失败与内容被篡改项不可直接重试）。 */
  retryable: boolean;
}

/** 超过此数量在确认阶段显示大批量提示 */
const LARGE_BATCH_THRESHOLD = 500;
/** 分页拉取每页上限（契约 page_size ≤ 100） */
const REMOTE_FETCH_PAGE_SIZE = 100;

/** 校验阶段 2 重新 pack 的包与阶段 1 用户确认时的逐字节指纹与文件清单是否完全一致。 */
function matchesBaseline(
  baseline: UploadBaseline,
  bundle: AssetBundle
): boolean {
  if (
    bundle.bundle_sha256 !== baseline.bundleSha256 ||
    bundle.manifest_sha256 !== baseline.manifestSha256
  ) {
    return false;
  }
  if (bundle.manifest.files.length !== baseline.files.length) return false;
  const expected = new Set(
    baseline.files.map((f) => `${f.path}\u0000${f.size}\u0000${f.sha256}`)
  );
  return bundle.manifest.files.every((f) =>
    expected.has(`${f.path}\u0000${f.size}\u0000${f.sha256}`)
  );
}

const STATUS_SORT_RANK: Record<ItemStatus, number> = {
  failed: 0,
  skipped: 1,
  success: 2,
};

export function BatchDialog({
  mode,
  localAssets,
  localProjectRoot,
  localScopeContext,
  remoteFilter,
  capabilities,
  defaultDestDir,
  defaultProjectRoot,
  dirHint,
  pickDirectory,
  onDestDirUsed,
  onUploadCompleted,
  onClose,
}: {
  mode: BatchMode;
  localAssets: DiscoveredAsset[];
  localProjectRoot: string | null;
  localScopeContext: BatchLocalScopeContext;
  remoteFilter: BatchRemoteFilter;
  capabilities: CapabilityEntry[] | null;
  defaultDestDir: string;
  defaultProjectRoot: string;
  dirHint: string | null;
  pickDirectory: (onPicked: (dir: string) => void) => Promise<void>;
  onDestDirUsed: (dir: string) => void;
  onUploadCompleted: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();

  // 冻结弹层打开时的输入快照：阶段 1、派生统计与阶段 2 全链路统一读此快照，
  // 避免父组件刷新远端列表 / capabilities / dirHint 导致弹层状态漂移或被重置。
  const initSnapshotRef = useRef({
    mode,
    localAssets,
    localProjectRoot,
    localScopeContext,
    remoteFilter,
    capabilities,
  });
  const snap = initSnapshotRef.current;

  const [phase, setPhase] = useState<BatchPhase>("preparing");
  const [prepareNonce, setPrepareNonce] = useState(0);
  const [prepareError, setPrepareError] = useState<AssetErrorInfo | null>(null);
  const [prepareProgress, setPrepareProgress] = useState<{
    current: number;
    total: number;
  }>({ current: 0, total: snap.localAssets.length });

  // 阶段 1 准备好的候选数据
  const [uploadItems, setUploadItems] = useState<UploadPrepItem[]>([]);
  const [remoteItems, setRemoteItems] = useState<RemoteAsset[]>([]);
  const [excludedCount, setExcludedCount] = useState(0);

  // 阶段 1 确认表单状态
  const [sensitiveConfirmed, setSensitiveConfirmed] = useState(false);
  const [destDir, setDestDir] = useState(defaultDestDir);
  const [targetScope, setTargetScope] = useState<AssetScope>("user");
  const [installProjectRoot, setInstallProjectRoot] =
    useState(defaultProjectRoot);
  const [overwrite, setOverwrite] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // 阶段 2 运行态与阶段 3 结果
  const [runProgress, setRunProgress] = useState<{
    current: number;
    total: number;
    name: string;
  }>({ current: 0, total: 0, name: "" });
  const [cancelling, setCancelling] = useState(false);
  const [results, setResults] = useState<(BatchItemResult | null)[]>([]);
  const cancelRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRef.current = true;
    };
  }, []);

  // ===== 阶段 1 准备逻辑（挂载及失败重试时执行） =====
  useEffect(() => {
    const currentSnap = initSnapshotRef.current;
    let aborted = false;
    setPhase("preparing");
    setPrepareError(null);
    setFormError(null);
    setSensitiveConfirmed(false);

    if (currentSnap.mode === "upload") {
      const list = currentSnap.localAssets;
      setPrepareProgress({ current: 0, total: list.length });
      (async () => {
        const prepared: UploadPrepItem[] = [];
        for (let i = 0; i < list.length; i += 1) {
          if (aborted) return;
          const asset = list[i];
          setPrepareProgress({ current: i + 1, total: list.length });
          const root =
            asset.scope === "project" ? currentSnap.localProjectRoot : null;
          const requestId = newRequestId();
          try {
            // 阶段 1 同时 plan（取敏感字段与清单）+ pack（建立逐字节指纹基线）
            const plan = await planAgentAssetExport(
              asset.tool,
              asset.kind,
              asset.scope,
              asset.native_id,
              root,
              null
            );
            const bundle = await packAgentAsset(
              asset.tool,
              asset.kind,
              asset.scope,
              asset.native_id,
              root,
              null
            );
            const baseline: UploadBaseline = {
              bundleSha256: bundle.bundle_sha256,
              manifestSha256: bundle.manifest_sha256,
              files: bundle.manifest.files.map((f) => ({
                path: f.path,
                size: f.size,
                sha256: f.sha256,
              })),
            };
            let matchCount: number | null = null;
            try {
              const matches = await findRemoteMatches(asset);
              matchCount = matches.length;
            } catch {
              matchCount = null;
            }
            if (aborted) return;
            prepared.push({
              asset,
              requestId,
              plan,
              baseline,
              planError: null,
              matchCount,
            });
          } catch (e) {
            if (aborted) return;
            prepared.push({
              asset,
              requestId,
              plan: null,
              baseline: null,
              planError: toAssetError(e),
              matchCount: null,
            });
          }
        }
        if (aborted) return;
        setUploadItems(prepared);
        setPhase("confirm");
      })();
      return () => {
        aborted = true;
      };
    }

    // download / install：循环分页拉取当前筛选条件下的全部远端资源
    setPrepareProgress({ current: 0, total: 0 });
    (async () => {
      try {
        const collected: RemoteAsset[] = [];
        const seen = new Set<string>();
        let page = 1;
        // 保护上限，避免服务端异常分页导致死循环
        while (page <= 500) {
          if (aborted) return;
          const res = await listRemoteAgentAssets({
            tool: currentSnap.remoteFilter.tool || undefined,
            kind: currentSnap.remoteFilter.kind || undefined,
            scope: currentSnap.remoteFilter.scope || undefined,
            q: currentSnap.remoteFilter.q?.trim() || undefined,
            page,
            pageSize: REMOTE_FETCH_PAGE_SIZE,
          });
          if (aborted) return;
          for (const item of res.items) {
            if (!seen.has(item.asset_id)) {
              seen.add(item.asset_id);
              collected.push(item);
            }
          }
          setPrepareProgress({ current: collected.length, total: res.total });
          if (
            res.items.length < REMOTE_FETCH_PAGE_SIZE ||
            collected.length >= res.total ||
            res.items.length === 0
          ) {
            break;
          }
          page += 1;
        }
        if (aborted) return;
        const filtered =
          currentSnap.mode === "download"
            ? collected.filter((a) =>
                isRemoteExportable(currentSnap.capabilities, a)
              )
            : collected.filter(
                (a) =>
                  !installBlockedByFormat(a) &&
                  installableScopes(currentSnap.capabilities, a).length > 0
              );
        setRemoteItems(filtered);
        setExcludedCount(collected.length - filtered.length);
        if (currentSnap.mode === "install") {
          const scopes = SCOPE_ORDER.filter((s) =>
            filtered.some((a) =>
              installableScopes(currentSnap.capabilities, a).includes(s)
            )
          );
          setTargetScope(
            scopes.includes("user") ? "user" : scopes[0] ?? "user"
          );
        }
        setPhase("confirm");
      } catch (e) {
        if (aborted) return;
        setPrepareError(toAssetError(e));
        setPhase("confirm");
      }
    })();

    return () => {
      aborted = true;
    };
  }, [prepareNonce]);

  // ===== 阶段 1 派生汇总信息（统一基于快照 snap） =====
  const readyUploadItems = useMemo(
    () =>
      uploadItems.filter(
        (item) => item.planError == null && item.baseline != null
      ),
    [uploadItems]
  );

  const failedPrepUploadItems = useMemo(
    () =>
      uploadItems.filter(
        (item) => item.planError != null || item.baseline == null
      ),
    [uploadItems]
  );

  const uploadTotalFiles = useMemo(
    () =>
      readyUploadItems.reduce(
        (sum, item) => sum + (item.plan ? item.plan.files.length : 0),
        0
      ),
    [readyUploadItems]
  );

  const uploadMatchSummary = useMemo(() => {
    if (snap.mode !== "upload" || readyUploadItems.length === 0) return null;
    if (readyUploadItems.some((item) => item.matchCount == null)) {
      return { update: "—", create: "—", multi: "—" };
    }
    let update = 0;
    let create = 0;
    let multi = 0;
    for (const item of readyUploadItems) {
      if (item.matchCount === 1) update += 1;
      else if (item.matchCount === 0) create += 1;
      else if ((item.matchCount ?? 0) >= 2) multi += 1;
    }
    return {
      update: String(update),
      create: String(create),
      multi: String(multi),
    };
  }, [readyUploadItems, snap.mode]);

  const sensitiveGroups = useMemo(
    () =>
      readyUploadItems.filter(
        (item) => item.plan != null && item.plan.sensitive_fields.length > 0
      ),
    [readyUploadItems]
  );

  const hasSensitive = sensitiveGroups.length > 0;

  const involvedToolsText = useMemo(() => {
    const tools =
      snap.mode === "upload"
        ? readyUploadItems.map((i) => i.asset.tool)
        : remoteItems.map((i) => i.tool);
    const unique = Array.from(new Set(tools)).map(toolDisplayName);
    return unique.length > 0
      ? unique.join(t("dashboard.agentAssets.batch.listSeparator"))
      : "—";
  }, [readyUploadItems, remoteItems, snap.mode, t]);

  const scopeSummaryText = useMemo(() => {
    if (snap.mode === "upload") {
      const ctx = snap.localScopeContext;
      const base = `${toolDisplayName(ctx.tool)} / ${kindLabel(t, ctx.kind)} / ${scopeLabel(t, ctx.scope)}`;
      return ctx.query
        ? `${base} · ${t("dashboard.agentAssets.batch.scopeLocalFiltered", {
            q: ctx.query,
          })}`
        : base;
    }
    const rf = snap.remoteFilter;
    const parts = [
      rf.tool
        ? toolDisplayName(rf.tool)
        : t("dashboard.agentAssets.remote.allTools"),
      rf.kind
        ? kindLabel(t, rf.kind)
        : t("dashboard.agentAssets.remote.allKinds"),
      rf.scope
        ? scopeLabel(t, rf.scope)
        : t("dashboard.agentAssets.remote.allScopes"),
    ];
    const queryPart = rf.q?.trim()
      ? ` · ${t("dashboard.agentAssets.batch.scopeKeyword", { q: rf.q.trim() })}`
      : "";
    return `${parts.join(" / ")}${queryPart} · ${t(
      "dashboard.agentAssets.batch.scopeRemoteAllPages"
    )}`;
  }, [snap.localScopeContext, snap.mode, snap.remoteFilter, t]);

  const availableInstallScopes = useMemo(() => {
    if (snap.mode !== "install") return [] as AssetScope[];
    return SCOPE_ORDER.filter((s) =>
      remoteItems.some((a) =>
        installableScopes(snap.capabilities, a).includes(s)
      )
    );
  }, [remoteItems, snap.capabilities, snap.mode]);

  const scopeSkipCount = useMemo(() => {
    if (snap.mode !== "install") return 0;
    return remoteItems.filter(
      (a) => !installableScopes(snap.capabilities, a).includes(targetScope)
    ).length;
  }, [remoteItems, snap.capabilities, snap.mode, targetScope]);

  const hasUnverifiedInstallTool = useMemo(() => {
    if (snap.mode !== "install") return false;
    return remoteItems.some((a) => toolUnverified(snap.capabilities, a));
  }, [remoteItems, snap.capabilities, snap.mode]);

  const actionableCount =
    snap.mode === "upload" ? readyUploadItems.length : remoteItems.length;

  // ===== 阶段 2 串行执行引擎 =====
  const executeBatch = useCallback(
    async (indices: number[], baseResults: (BatchItemResult | null)[]) => {
      const currentSnap = initSnapshotRef.current;
      cancelRef.current = false;
      setCancelling(false);
      setPhase("running");
      const nextResults = [...baseResults];
      setResults(nextResults);
      const trimmedDest = destDir.trim();
      const trimmedRoot =
        targetScope === "project" ? installProjectRoot.trim() : null;

      let uploadHadRun = false;
      let downloadHadWritten = false;

      for (let pos = 0; pos < indices.length; pos += 1) {
        const idx = indices[pos];
        if (cancelRef.current) {
          for (let rem = pos; rem < indices.length; rem += 1) {
            const remIdx = indices[rem];
            // 重试过程中取消时，保留该项已有的失败结果，不覆盖为「已取消」
            if (nextResults[remIdx] != null) continue;
            if (currentSnap.mode === "upload") {
              const a = uploadItems[remIdx].asset;
              nextResults[remIdx] = {
                key: `${a.tool}:${a.kind}:${a.scope}:${a.native_id}`,
                tool: a.tool,
                displayName: a.display_name,
                nativeId: a.native_id,
                status: "skipped",
                detail: t("dashboard.agentAssets.batch.cancelledReason"),
                warnings: [],
                backupDir: null,
                retryable: false,
              };
            } else {
              const a = remoteItems[remIdx];
              nextResults[remIdx] = {
                key: a.asset_id,
                tool: a.tool,
                displayName: a.display_name,
                nativeId: a.native_id,
                status: "skipped",
                detail: t("dashboard.agentAssets.batch.cancelledReason"),
                warnings: [],
                backupDir: null,
                retryable: false,
              };
            }
          }
          if (mountedRef.current) setResults([...nextResults]);
          break;
        }

        if (currentSnap.mode === "upload") {
          const prep = uploadItems[idx];
          const asset = prep.asset;
          const itemKey = `${asset.tool}:${asset.kind}:${asset.scope}:${asset.native_id}`;
          if (mountedRef.current) {
            setRunProgress({
              current: pos + 1,
              total: indices.length,
              name: asset.display_name,
            });
          }
          // 防御：预检无基线项绝不执行上传
          if (!prep.baseline || prep.planError) {
            nextResults[idx] = {
              key: itemKey,
              tool: asset.tool,
              displayName: asset.display_name,
              nativeId: asset.native_id,
              status: "failed",
              detail: prep.planError
                ? errorText(t, prep.planError)
                : t("dashboard.agentAssets.server.unknown"),
              warnings: [],
              backupDir: null,
              retryable: false,
            };
            if (mountedRef.current) setResults([...nextResults]);
            continue;
          }

          uploadHadRun = true;
          const root =
            asset.scope === "project" ? currentSnap.localProjectRoot : null;
          try {
            // 阶段 2 重新 pack，并与阶段 1 逐字节指纹基线比对；不一致则拦截，绝不上传
            const bundle = await packAgentAsset(
              asset.tool,
              asset.kind,
              asset.scope,
              asset.native_id,
              root,
              null
            );
            if (!matchesBaseline(prep.baseline, bundle)) {
              nextResults[idx] = {
                key: itemKey,
                tool: asset.tool,
                displayName: asset.display_name,
                nativeId: asset.native_id,
                status: "failed",
                detail: t("dashboard.agentAssets.batch.contentChanged"),
                warnings: [],
                backupDir: null,
                retryable: false,
              };
              if (mountedRef.current) setResults([...nextResults]);
              continue;
            }

            const matches = await findRemoteMatches(asset);
            if (matches.length >= 2) {
              nextResults[idx] = {
                key: itemKey,
                tool: asset.tool,
                displayName: asset.display_name,
                nativeId: asset.native_id,
                status: "skipped",
                detail: t(
                  "dashboard.agentAssets.batch.multipleMatchesSkipped"
                ),
                warnings: [],
                backupDir: null,
                retryable: false,
              };
              if (mountedRef.current) setResults([...nextResults]);
              continue;
            }

            const res =
              matches.length === 1
                ? await updateRemoteAgentAsset(
                    matches[0].asset_id,
                    matches[0].latest_version,
                    bundle
                  )
                : await uploadAgentAsset(bundle, prep.requestId);

            const tags: string[] = [];
            if (res.replayed) {
              tags.push(t("dashboard.agentAssets.plan.replayed"));
            }
            if (res.deduplicated) {
              tags.push(t("dashboard.agentAssets.plan.deduplicated"));
            }
            const detail =
              tags.length > 0
                ? t("dashboard.agentAssets.batch.uploadedDetailWithTag", {
                    version: res.revision.version,
                    tags: tags.join(" / "),
                  })
                : t("dashboard.agentAssets.batch.uploadedDetail", {
                    version: res.revision.version,
                  });
            nextResults[idx] = {
              key: itemKey,
              tool: asset.tool,
              displayName: asset.display_name,
              nativeId: asset.native_id,
              status: "success",
              detail,
              warnings: [],
              backupDir: null,
              retryable: false,
            };
          } catch (e) {
            const err = toAssetError(e);
            if (err.code === "VERSION_CONFLICT") {
              const current = numberDetail(err, "current_version");
              nextResults[idx] = {
                key: itemKey,
                tool: asset.tool,
                displayName: asset.display_name,
                nativeId: asset.native_id,
                status: "failed",
                detail: t("dashboard.agentAssets.batch.conflictFailed", {
                  current: current ?? "?",
                }),
                warnings: [],
                backupDir: null,
                retryable: true,
              };
            } else {
              nextResults[idx] = {
                key: itemKey,
                tool: asset.tool,
                displayName: asset.display_name,
                nativeId: asset.native_id,
                status: "failed",
                detail: errorText(t, err),
                warnings: [],
                backupDir: null,
                retryable: true,
              };
            }
          }
        } else if (currentSnap.mode === "download") {
          const asset = remoteItems[idx];
          if (mountedRef.current) {
            setRunProgress({
              current: pos + 1,
              total: indices.length,
              name: asset.display_name,
            });
          }
          try {
            const bundle = await fetchAgentAssetBundle(
              asset.asset_id,
              asset.latest_version
            );
            const res = await exportAgentAssetBundleToDisk(
              bundle,
              trimmedDest,
              false
            );
            if (res.written.length > 0) downloadHadWritten = true;
            if (res.written.length === 0 && res.skipped.length > 0) {
              nextResults[idx] = {
                key: asset.asset_id,
                tool: asset.tool,
                displayName: asset.display_name,
                nativeId: asset.native_id,
                status: "skipped",
                detail: t("dashboard.agentAssets.batch.downloadSkippedExisting", {
                  n: res.skipped.length,
                }),
                warnings: res.warnings,
                backupDir: res.backup_dir,
                retryable: false,
              };
            } else {
              nextResults[idx] = {
                key: asset.asset_id,
                tool: asset.tool,
                displayName: asset.display_name,
                nativeId: asset.native_id,
                status: "success",
                detail:
                  res.skipped.length > 0
                    ? t(
                        "dashboard.agentAssets.batch.downloadWrittenWithSkipped",
                        {
                          written: res.written.length,
                          skipped: res.skipped.length,
                        }
                      )
                    : t("dashboard.agentAssets.batch.downloadWritten", {
                        n: res.written.length,
                      }),
                warnings: res.warnings,
                backupDir: res.backup_dir,
                retryable: false,
              };
            }
          } catch (e) {
            nextResults[idx] = {
              key: asset.asset_id,
              tool: asset.tool,
              displayName: asset.display_name,
              nativeId: asset.native_id,
              status: "failed",
              detail: actionErrorText(t, toAssetError(e)),
              warnings: [],
              backupDir: null,
              retryable: true,
            };
          }
        } else {
          // install
          const asset = remoteItems[idx];
          if (mountedRef.current) {
            setRunProgress({
              current: pos + 1,
              total: indices.length,
              name: asset.display_name,
            });
          }
          if (installBlockedByFormat(asset)) {
            nextResults[idx] = {
              key: asset.asset_id,
              tool: asset.tool,
              displayName: asset.display_name,
              nativeId: asset.native_id,
              status: "skipped",
              detail: t("dashboard.agentAssets.batch.installSkippedFormat"),
              warnings: [],
              backupDir: null,
              retryable: false,
            };
          } else if (
            !installableScopes(currentSnap.capabilities, asset).includes(
              targetScope
            )
          ) {
            nextResults[idx] = {
              key: asset.asset_id,
              tool: asset.tool,
              displayName: asset.display_name,
              nativeId: asset.native_id,
              status: "skipped",
              detail: t("dashboard.agentAssets.batch.installSkippedScope", {
                scope: scopeLabel(t, targetScope),
              }),
              warnings: [],
              backupDir: null,
              retryable: false,
            };
          } else {
            try {
              const bundle = await fetchAgentAssetBundle(
                asset.asset_id,
                asset.latest_version
              );
              const res = await installAgentAssetBundle(
                bundle,
                targetScope,
                trimmedRoot,
                overwrite
              );
              if (res.installed_paths.length === 0 && res.skipped.length > 0) {
                nextResults[idx] = {
                  key: asset.asset_id,
                  tool: asset.tool,
                  displayName: asset.display_name,
                  nativeId: asset.native_id,
                  status: "skipped",
                  detail: t(
                    "dashboard.agentAssets.batch.installSkippedExisting",
                    {
                      n: res.skipped.length,
                    }
                  ),
                  warnings: res.warnings,
                  backupDir: res.backup_dir,
                  retryable: false,
                };
              } else {
                nextResults[idx] = {
                  key: asset.asset_id,
                  tool: asset.tool,
                  displayName: asset.display_name,
                  nativeId: asset.native_id,
                  status: "success",
                  detail:
                    res.skipped.length > 0
                      ? t(
                          "dashboard.agentAssets.batch.installWrittenWithSkipped",
                          {
                            installed: res.installed_paths.length,
                            skipped: res.skipped.length,
                          }
                        )
                      : t("dashboard.agentAssets.batch.installWritten", {
                          n: res.installed_paths.length,
                        }),
                  warnings: res.warnings,
                  backupDir: res.backup_dir,
                  retryable: false,
                };
              }
            } catch (e) {
              nextResults[idx] = {
                key: asset.asset_id,
                tool: asset.tool,
                displayName: asset.display_name,
                nativeId: asset.native_id,
                status: "failed",
                detail: actionErrorText(t, toAssetError(e)),
                warnings: [],
                backupDir: null,
                retryable: true,
              };
            }
          }
        }

        if (mountedRef.current) {
          setResults([...nextResults]);
        }
      }

      if (currentSnap.mode === "upload" && uploadHadRun) {
        onUploadCompleted();
      }
      if (currentSnap.mode === "download" && downloadHadWritten && trimmedDest) {
        onDestDirUsed(trimmedDest);
      }
      if (mountedRef.current) {
        setCancelling(false);
        setPhase("result");
      }
    },
    [
      destDir,
      installProjectRoot,
      onDestDirUsed,
      onUploadCompleted,
      overwrite,
      remoteItems,
      t,
      targetScope,
      uploadItems,
    ]
  );

  const handleStart = useCallback(() => {
    setFormError(null);
    if (actionableCount === 0) return;
    if (snap.mode === "upload" && hasSensitive && !sensitiveConfirmed) return;
    if (snap.mode === "download") {
      if (!destDir.trim()) {
        setFormError(t("dashboard.agentAssets.plan.destDirRequired"));
        return;
      }
      if (!isAbsolutePath(destDir)) {
        setFormError(t("dashboard.agentAssets.batch.absolutePathRequired"));
        return;
      }
    }
    if (snap.mode === "install" && targetScope === "project") {
      if (!installProjectRoot.trim()) {
        setFormError(t("dashboard.agentAssets.transfer.projectRootRequired"));
        return;
      }
      if (!isAbsolutePath(installProjectRoot)) {
        setFormError(t("dashboard.agentAssets.batch.absolutePathRequired"));
        return;
      }
    }

    if (snap.mode === "upload") {
      // 预检失败项直接标为 failed 且不进入阶段 2 执行队列
      const execIndices: number[] = [];
      const baseResults: (BatchItemResult | null)[] = uploadItems.map(
        (prep, idx) => {
          if (prep.planError != null || prep.baseline == null) {
            return {
              key: `${prep.asset.tool}:${prep.asset.kind}:${prep.asset.scope}:${prep.asset.native_id}`,
              tool: prep.asset.tool,
              displayName: prep.asset.display_name,
              nativeId: prep.asset.native_id,
              status: "failed",
              detail: prep.planError
                ? errorText(t, prep.planError)
                : t("dashboard.agentAssets.server.unknown"),
              warnings: [],
              backupDir: null,
              retryable: false,
            };
          }
          execIndices.push(idx);
          return null;
        }
      );
      void executeBatch(execIndices, baseResults);
      return;
    }

    const allIndices = Array.from({ length: remoteItems.length }, (_, i) => i);
    const emptyBase = Array.from(
      { length: remoteItems.length },
      () => null as BatchItemResult | null
    );
    void executeBatch(allIndices, emptyBase);
  }, [
    actionableCount,
    destDir,
    executeBatch,
    hasSensitive,
    installProjectRoot,
    remoteItems.length,
    sensitiveConfirmed,
    snap.mode,
    t,
    targetScope,
    uploadItems,
  ]);

  const handleRetryFailed = useCallback(() => {
    const failedIndices: number[] = [];
    results.forEach((item, idx) => {
      if (item?.status === "failed" && item.retryable) failedIndices.push(idx);
    });
    if (failedIndices.length === 0) return;
    void executeBatch(failedIndices, results);
  }, [executeBatch, results]);

  // 统计结果与按「失败 → 跳过 → 成功」排序的展示列表
  const stats = useMemo(() => {
    let success = 0;
    let skipped = 0;
    let failed = 0;
    let retryableFailed = 0;
    for (const r of results) {
      if (!r) continue;
      if (r.status === "success") success += 1;
      else if (r.status === "skipped") skipped += 1;
      else {
        failed += 1;
        if (r.retryable) retryableFailed += 1;
      }
    }
    return { success, skipped, failed, retryableFailed };
  }, [results]);

  const sortedResults = useMemo(() => {
    return results
      .map((item, idx) => (item ? { item, idx } : null))
      .filter((entry): entry is { item: BatchItemResult; idx: number } =>
        Boolean(entry)
      )
      .sort(
        (a, b) =>
          STATUS_SORT_RANK[a.item.status] - STATUS_SORT_RANK[b.item.status] ||
          a.idx - b.idx
      );
  }, [results]);

  const title =
    snap.mode === "upload"
      ? t("dashboard.agentAssets.batch.uploadTitle")
      : snap.mode === "download"
        ? t("dashboard.agentAssets.batch.downloadTitle")
        : t("dashboard.agentAssets.batch.installTitle");

  const startDisabled =
    actionableCount === 0 ||
    prepareError != null ||
    (snap.mode === "upload" && hasSensitive && !sensitiveConfirmed) ||
    (snap.mode === "install" && availableInstallScopes.length === 0);

  const percent =
    runProgress.total > 0
      ? Math.min(100, Math.round((runProgress.current / runProgress.total) * 100))
      : 0;

  return (
    <Modal
      title={title}
      closeDisabled={phase === "running"}
      onClose={() => {
        if (phase !== "running") onClose();
      }}
      footer={
        <>
          {phase === "preparing" && (
            <button type="button" className="db-btn" onClick={onClose}>
              {t("dashboard.agentAssets.batch.close")}
            </button>
          )}
          {phase === "confirm" && (
            <>
              <button type="button" className="db-btn" onClick={onClose}>
                {t("dashboard.agentAssets.batch.close")}
              </button>
              {prepareError ? (
                <button
                  type="button"
                  className="db-btn db-btn--primary"
                  onClick={() => setPrepareNonce((n) => n + 1)}
                >
                  {t("dashboard.agentAssets.batch.retryPrepare")}
                </button>
              ) : (
                <button
                  type="button"
                  className="db-btn db-btn--primary"
                  disabled={startDisabled}
                  onClick={handleStart}
                >
                  {snap.mode === "upload"
                    ? t("dashboard.agentAssets.batch.startUpload", {
                        n: actionableCount,
                      })
                    : snap.mode === "download"
                      ? t("dashboard.agentAssets.batch.startDownload", {
                          n: actionableCount,
                        })
                      : t("dashboard.agentAssets.batch.startInstall", {
                          n: actionableCount,
                        })}
                </button>
              )}
            </>
          )}
          {phase === "running" && (
            <button
              type="button"
              className="db-btn"
              disabled={cancelling}
              onClick={() => {
                cancelRef.current = true;
                setCancelling(true);
              }}
            >
              {cancelling
                ? t("dashboard.agentAssets.batch.cancelling")
                : t("dashboard.agentAssets.batch.cancel")}
            </button>
          )}
          {phase === "result" && (
            <>
              {stats.retryableFailed > 0 && (
                <button
                  type="button"
                  className="db-btn"
                  onClick={handleRetryFailed}
                >
                  {t("dashboard.agentAssets.batch.retryFailed", {
                    n: stats.retryableFailed,
                  })}
                </button>
              )}
              <button
                type="button"
                className="db-btn db-btn--primary"
                onClick={onClose}
              >
                {t("dashboard.agentAssets.batch.close")}
              </button>
            </>
          )}
        </>
      }
    >
      {/* 阶段 1a：准备中 */}
      {phase === "preparing" && (
        <div className="py-6 text-center text-[12px]" style={dimText}>
          {snap.mode === "upload"
            ? t("dashboard.agentAssets.batch.preparingUpload", {
                current: prepareProgress.current,
                total: prepareProgress.total,
              })
            : t("dashboard.agentAssets.batch.preparingRemote", {
                count: prepareProgress.current,
              })}
        </div>
      )}

      {/* 阶段 1b：确认 */}
      {phase === "confirm" && (
        <div className="flex flex-col gap-3">
          {prepareError ? (
            <AlertBanner type="error">
              {t("dashboard.agentAssets.batch.prepareFailed", {
                error: errorText(t, prepareError),
              })}
              <button
                type="button"
                className="db-linkbtn ml-2"
                onClick={() => setPrepareNonce((n) => n + 1)}
              >
                {t("dashboard.agentAssets.batch.retryPrepare")}
              </button>
            </AlertBanner>
          ) : (
            <>
              {/* 摘要卡 */}
              <div
                className="rounded-xl border px-3 py-2.5 text-[12px]"
                style={{
                  borderColor: "var(--db-border)",
                  background: "var(--db-hover)",
                }}
              >
                <p className="mb-1 text-[11px]" style={dimText}>
                  {t("dashboard.agentAssets.batch.scopeLabel", {
                    scope: scopeSummaryText,
                  })}
                </p>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  <span style={{ color: "var(--db-text)" }}>
                    {t("dashboard.agentAssets.batch.summaryCount", {
                      n: actionableCount,
                    })}
                  </span>
                  <span style={dimText}>
                    {t("dashboard.agentAssets.batch.summaryTools", {
                      tools: involvedToolsText,
                    })}
                  </span>
                  {snap.mode === "upload" && (
                    <span style={dimText}>
                      {t("dashboard.agentAssets.batch.summaryFiles", {
                        n: uploadTotalFiles,
                      })}
                    </span>
                  )}
                </div>
                {snap.mode === "upload" && uploadMatchSummary && (
                  <p className="mt-1 text-[11px]" style={dimText}>
                    {t("dashboard.agentAssets.batch.uploadActionSummary", {
                      update: uploadMatchSummary.update,
                      create: uploadMatchSummary.create,
                      multi: uploadMatchSummary.multi,
                    })}
                  </p>
                )}
                {snap.mode === "download" && excludedCount > 0 && (
                  <p className="mt-1 text-[11px]" style={dimText}>
                    {t("dashboard.agentAssets.batch.excludedExport", {
                      n: excludedCount,
                    })}
                  </p>
                )}
                {snap.mode === "install" && excludedCount > 0 && (
                  <p className="mt-1 text-[11px]" style={dimText}>
                    {t("dashboard.agentAssets.batch.excludedInstall", {
                      n: excludedCount,
                    })}
                  </p>
                )}
              </div>

              {/* 预检失败项（单独列出且不进入阶段 2 执行） */}
              {snap.mode === "upload" && failedPrepUploadItems.length > 0 && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-600">
                  <div className="font-semibold">
                    {t("dashboard.agentAssets.batch.precheckFailedTitle", {
                      n: failedPrepUploadItems.length,
                    })}
                  </div>
                  <ul className="mt-1 max-h-32 list-disc space-y-0.5 overflow-y-auto break-words pl-4">
                    {failedPrepUploadItems.map((item) => (
                      <li key={`${item.asset.tool}:${item.asset.native_id}`}>
                        <span className="font-medium">
                          {item.asset.display_name}
                        </span>{" "}
                        <span className="num db-mono opacity-80">
                          ({item.asset.native_id})
                        </span>
                        ：{item.planError ? errorText(t, item.planError) : "—"}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {actionableCount === 0 ? (
                <p className="db-empty">
                  {t("dashboard.agentAssets.batch.noEligibleItems")}
                </p>
              ) : (
                <>
                  {actionableCount > LARGE_BATCH_THRESHOLD && (
                    <AlertBanner type="warning">
                      {t("dashboard.agentAssets.batch.largeCountWarning", {
                        count: actionableCount,
                        n: LARGE_BATCH_THRESHOLD,
                      })}
                    </AlertBanner>
                  )}

                  {formError && (
                    <AlertBanner type="error">{formError}</AlertBanner>
                  )}

                  {/* upload：更新策略提示 + 敏感字段汇总 + 强制勾选确认 */}
                  {snap.mode === "upload" && (
                    <>
                      <p className="text-[11px]" style={dimText}>
                        {t("dashboard.agentAssets.batch.uploadUpdateNote")}
                      </p>
                      {hasSensitive && (
                        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-[11px] text-rose-600">
                          <div className="font-semibold">
                            {t(
                              "dashboard.agentAssets.batch.sensitiveWarningTitle"
                            )}
                          </div>
                          <div className="mt-1.5 max-h-44 space-y-1.5 overflow-y-auto">
                            {sensitiveGroups.map((item) => (
                              <div
                                key={`${item.asset.tool}:${item.asset.native_id}`}
                              >
                                <div className="font-medium">
                                  {item.asset.display_name}{" "}
                                  <span className="num db-mono opacity-80">
                                    ({item.asset.native_id})
                                  </span>
                                </div>
                                <ul className="list-disc break-all pl-4">
                                  {item.plan!.sensitive_fields.map((f, i) => (
                                    <li key={`${f.file}-${f.field}-${i}`}>
                                      <span className="num db-mono">
                                        {f.file}
                                      </span>{" "}
                                      · {f.field}: {f.reason}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            ))}
                          </div>
                          <label className="mt-2.5 flex cursor-pointer items-center gap-2 font-medium">
                            <input
                              type="checkbox"
                              checked={sensitiveConfirmed}
                              onChange={(e) =>
                                setSensitiveConfirmed(e.target.checked)
                              }
                            />
                            {t("dashboard.agentAssets.batch.sensitiveConfirm")}
                          </label>
                        </div>
                      )}
                    </>
                  )}

                  {/* download：目标目录 */}
                  {snap.mode === "download" && (
                    <>
                      <label className="flex flex-col gap-1">
                        <span
                          className="text-[11px] font-semibold"
                          style={{ color: "var(--db-text)" }}
                        >
                          {t("dashboard.agentAssets.plan.destDir")}
                        </span>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            className={`${inputClass} flex-1`}
                            value={destDir}
                            placeholder={t(
                              "dashboard.agentAssets.plan.destDirPlaceholder"
                            )}
                            onChange={(e) => {
                              setDestDir(e.target.value);
                              setFormError(null);
                            }}
                          />
                          <button
                            type="button"
                            className="db-btn db-btn--sm"
                            onClick={() =>
                              void pickDirectory((dir) => {
                                setDestDir(dir);
                                setFormError(null);
                              })
                            }
                          >
                            {t("dashboard.agentAssets.select.chooseDir")}
                          </button>
                        </div>
                        {dirHint && (
                          <span className="text-[11px]" style={dimText}>
                            {dirHint}
                          </span>
                        )}
                      </label>
                      <div className="space-y-1 text-[11px]" style={dimText}>
                        <p>{t("dashboard.agentAssets.transfer.downloadHint")}</p>
                        <p>
                          {t(
                            "dashboard.agentAssets.batch.downloadSkipExistingHint"
                          )}
                        </p>
                      </div>
                    </>
                  )}

                  {/* install：作用域 + 项目根 + 覆盖开关 + 未实测提示 */}
                  {snap.mode === "install" && (
                    <>
                      {hasUnverifiedInstallTool && (
                        <AlertBanner type="warning">
                          {t("dashboard.agentAssets.transfer.unverifiedHint")}
                        </AlertBanner>
                      )}
                      <div>
                        <div
                          className="mb-1 text-[11px] font-semibold"
                          style={{ color: "var(--db-text)" }}
                        >
                          {t("dashboard.agentAssets.transfer.installScope")}
                        </div>
                        <div className="db-seg db-seg--sm" role="group">
                          {availableInstallScopes.map((s) => (
                            <button
                              key={s}
                              type="button"
                              className={`db-seg__btn ${
                                targetScope === s ? "db-seg__btn--active" : ""
                              }`}
                              onClick={() => {
                                setTargetScope(s);
                                setFormError(null);
                              }}
                              aria-pressed={targetScope === s}
                            >
                              {scopeLabel(t, s)}
                            </button>
                          ))}
                        </div>
                        {scopeSkipCount > 0 && (
                          <p className="mt-1 text-[11px] text-amber-700">
                            {t("dashboard.agentAssets.batch.scopeSkipHint", {
                              n: scopeSkipCount,
                            })}
                          </p>
                        )}
                      </div>

                      {targetScope === "project" && (
                        <label className="flex flex-col gap-1">
                          <span
                            className="text-[11px] font-semibold"
                            style={{ color: "var(--db-text)" }}
                          >
                            {t("dashboard.agentAssets.transfer.projectRoot")}
                          </span>
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              className={`${inputClass} flex-1`}
                              value={installProjectRoot}
                              list={PROJECT_DATALIST_ID}
                              placeholder={t(
                                "dashboard.agentAssets.select.projectRootPlaceholder"
                              )}
                              onChange={(e) => {
                                setInstallProjectRoot(e.target.value);
                                setFormError(null);
                              }}
                            />
                            <button
                              type="button"
                              className="db-btn db-btn--sm"
                              onClick={() =>
                                void pickDirectory((dir) => {
                                  setInstallProjectRoot(dir);
                                  setFormError(null);
                                })
                              }
                            >
                              {t("dashboard.agentAssets.select.chooseDir")}
                            </button>
                          </div>
                          {dirHint && (
                            <span className="text-[11px]" style={dimText}>
                              {dirHint}
                            </span>
                          )}
                        </label>
                      )}

                      <label
                        className="flex items-center gap-2 text-[11px]"
                        style={dimText}
                      >
                        <input
                          type="checkbox"
                          checked={overwrite}
                          onChange={(e) => setOverwrite(e.target.checked)}
                        />
                        {t("dashboard.agentAssets.plan.overwrite")}
                      </label>

                      <p className="text-[11px]" style={dimText}>
                        {t("dashboard.agentAssets.transfer.installHint")}
                      </p>
                    </>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* 阶段 2：串行执行中 */}
      {phase === "running" && (
        <div className="flex flex-col gap-3 py-2">
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span
              className="truncate font-medium"
              style={{ color: "var(--db-text)" }}
            >
              {t("dashboard.agentAssets.batch.progress", {
                current: runProgress.current,
                total: runProgress.total,
                name: runProgress.name,
              })}
            </span>
            <span className="num db-mono shrink-0 text-[11px]" style={dimText}>
              {percent}%
            </span>
          </div>
          <div
            className="h-2 w-full overflow-hidden rounded-full"
            style={{ background: "var(--db-track)" }}
          >
            <div
              className="h-full rounded-full transition-all duration-150"
              style={{
                width: `${percent}%`,
                background: "var(--db-accent, #2563eb)",
              }}
            />
          </div>
          <div className="text-[11px]" style={dimText}>
            {t("dashboard.agentAssets.batch.summaryResult", {
              success: stats.success,
              skipped: stats.skipped,
              failed: stats.failed,
            })}
          </div>
        </div>
      )}

      {/* 阶段 3：结果汇总（按 失败 → 跳过 → 成功 排序） */}
      {phase === "result" && (
        <div className="flex flex-col gap-3">
          <div
            className="flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-[12px]"
            style={{
              borderColor: "var(--db-border)",
              background: "var(--db-hover)",
            }}
          >
            <span className="font-semibold" style={{ color: "var(--db-text)" }}>
              {t("dashboard.agentAssets.batch.summaryResult", {
                success: stats.success,
                skipped: stats.skipped,
                failed: stats.failed,
              })}
            </span>
          </div>

          <div
            className="max-h-72 overflow-y-auto rounded-xl border"
            style={{ borderColor: "var(--db-border)" }}
          >
            {sortedResults.map(({ item, idx }) => {
              const badgeClass =
                item.status === "success"
                  ? "bg-emerald-500/15 text-emerald-700"
                  : item.status === "skipped"
                    ? "bg-amber-500/15 text-amber-700"
                    : "bg-rose-500/15 text-rose-600";
              const statusLabel =
                item.status === "success"
                  ? t("dashboard.agentAssets.batch.statusSuccess")
                  : item.status === "skipped"
                    ? t("dashboard.agentAssets.batch.statusSkipped")
                    : t("dashboard.agentAssets.batch.statusFailed");
              return (
                <div
                  key={`${item.key}-${idx}`}
                  className="flex flex-wrap items-start justify-between gap-2 border-b px-3 py-2 text-[11px] last:border-b-0"
                  style={{ borderColor: "var(--db-row-border)" }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className="font-semibold"
                        style={{ color: "var(--db-text)" }}
                      >
                        {item.displayName}
                      </span>
                      <span className="num db-mono text-[10px]" style={dimText}>
                        {item.nativeId}
                      </span>
                      <span className="db-tag db-tag--manual">
                        {toolDisplayName(item.tool)}
                      </span>
                    </div>
                    <p
                      className="mt-0.5 break-words text-[11px]"
                      style={dimText}
                    >
                      {item.detail}
                    </p>
                    {item.backupDir && (
                      <p
                        className="num db-mono mt-0.5 break-all text-[10px]"
                        style={dimText}
                      >
                        {t("dashboard.agentAssets.transfer.backupDir", {
                          dir: item.backupDir,
                        })}
                      </p>
                    )}
                    {item.warnings.length > 0 && (
                      <ul className="mt-1 list-disc space-y-0.5 break-words pl-4 text-[10px] text-amber-700">
                        {item.warnings.map((warning, wIdx) => (
                          <li key={`${warning}-${wIdx}`}>{warning}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${badgeClass}`}
                  >
                    {statusLabel}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Modal>
  );
}
