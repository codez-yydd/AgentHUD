import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

type ImageCommand = "island_clipboard_thumbnail" | "island_media_cover";

/** 每个挂载点最多保留一个 URL。切歌 / 删除 / 关闭时丢弃晚到的响应并释放旧 URL。 */
export function useBinaryImage(command: ImageCommand, id: number | undefined) {
  const [image, setImage] = useState<{ id: number; url: string } | null>(null);
  useEffect(() => {
    if (id == null) {
      setImage(null);
      return;
    }
    let current = true;
    let url: string | undefined;
    void invoke<ArrayBuffer>(command, { id }).then((bytes) => {
      if (!current) return;
      url = URL.createObjectURL(new Blob([bytes]));
      setImage({ id, url });
    }).catch(() => {
      // 历史已被淘汰、播放器已切换等情况下沿用原本的缺图占位。
      if (current) setImage(null);
    });
    return () => {
      current = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [command, id]);
  return image && image.id === id ? image.url : "";
}
