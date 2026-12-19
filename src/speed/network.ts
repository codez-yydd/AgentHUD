export function networkLabel(status:string, zh:boolean) {
  switch(status) {
    case "http": return zh ? "已连接 · HTTP" : "Connected · HTTP";
    case "ws": return zh ? "已连接 · WebSocket" : "Connected · WebSocket";
    case "disabled": return zh ? "请先启用多设备同步 · 仅本机" : "Enable sync · Local only";
    case "unsupported": return zh ? "请更新同步服务端 · 仅本机" : "Update server · Local only";
    case "unauthorized": return zh ? "设备授权失效 · 仅本机" : "Check device token · Local only";
    case "connecting": return zh ? "连接中 · 仅本机" : "Connecting · Local only";
    default: return zh ? "同步离线 · 仅本机" : "Offline · Local only";
  }
}
