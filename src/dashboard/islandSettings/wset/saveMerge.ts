export type DraftValues = Record<string, unknown>;

/** 保存回执合并：后端 snapshot 是基准；发出后又被编辑的键覆盖为当前
 *  草稿值；后端未回写的键继续保留草稿值。 */
export function mergeSavedDraft(
  snapshotNext: DraftValues,
  draftNow: DraftValues,
  editedAfterSend: ReadonlySet<string>
): DraftValues {
  const nextDraft: DraftValues = { ...snapshotNext };
  for (const [key, value] of Object.entries(draftNow)) {
    if (editedAfterSend.has(key) || !(key in snapshotNext)) {
      nextDraft[key] = value;
    }
  }
  return nextDraft;
}
