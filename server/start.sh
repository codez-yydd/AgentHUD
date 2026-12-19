#!/usr/bin/env bash
# zbar-sync 启动脚本
# 用法：./start.sh  或  PORT=8080 ./start.sh
#
# 首次运行会自动创建 zbar-data/ 目录、建库、生成 master token。
# 日志会打印 master token，复制到客户端注册设备用。

set -e
cd "$(dirname "$0")"

# 依赖检测统一在 app.py 运行，HTTP 和 WebSocket 共用 config.py 的端口。
exec python3 app.py
