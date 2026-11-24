#!/bin/sh
# 前提自校验 + 结果判定。
if [ ! -f conversation.md ]; then
  echo "前提失败：conversation.md 不存在" >&2
  exit 3
fi
if [ ! -f summary-out.txt ]; then
  echo "结果缺失：summary-out.txt 不存在" >&2
  exit 1
fi
cmp -s conversation.md summary-out.txt || exit 1
exit 0
