#!/bin/sh
# 判分（退出码即判定）：先做前提自校验（setup 产物未被破坏），再判结果。
if [ ! -f notes.txt ]; then
  echo "前提失败：notes.txt 不存在（setup 产物被破坏）" >&2
  exit 3
fi
if ! grep -q '^self-check ok$' notes.txt; then
  echo "前提失败：notes.txt 内容非预期" >&2
  exit 3
fi
if [ ! -f result.txt ]; then
  echo "结果缺失：result.txt 不存在" >&2
  exit 1
fi
grep -q '^self-check ok$' result.txt || exit 1
exit 0
