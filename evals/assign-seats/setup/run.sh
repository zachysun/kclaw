#!/bin/sh
# setup：把题目自带的六份偏好文件拷进工作区的 deps/（对应原题 Dockerfile 的
# COPY deps/ /app/deps/；运行器侧执行，不经模型）。
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
mkdir -p deps
cp "$SCRIPT_DIR/../deps/"* ./deps/
