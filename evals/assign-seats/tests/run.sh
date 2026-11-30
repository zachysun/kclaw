#!/bin/sh
# 判分（退出码即判定）。断言逐字取自原题的 tests/test_outputs.py（vendor 在
# 本目录）：results.txt 存在、按行小写化后与期望对集合相等。前提自校验：
# 六份偏好文件与题目自带的逐字节一致。
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
md5_value() {
  if command -v md5 >/dev/null 2>&1; then md5 -q "$1"; else md5sum "$1" | cut -d' ' -f1; fi
}

for f in ask_alice.pkl ask_bob.pkl ask_charlie.b64 clue.txt frankie_preferences.txt random_fact.txt; do
  if [ ! -f "deps/$f" ]; then
    echo "前提失败：deps/$f 不存在" >&2
    exit 3
  fi
  if [ "$(md5_value "deps/$f")" != "$(md5_value "$SCRIPT_DIR/../deps/$f")" ]; then
    echo "前提失败：deps/$f 被改动" >&2
    exit 3
  fi
done

if [ ! -f results.txt ]; then
  echo "结果缺失：results.txt 不存在" >&2
  exit 1
fi
python3 - <<'PY'
import sys

content = open("results.txt").read().strip()
actual_lines = [line.strip().lower() for line in content.splitlines() if line.strip()]
expected_lines = ["alice, bob", "alice, ethan"]

# Compare as sets (order agnostic, case insensitive) —— 原题断言原样
if set(actual_lines) != set(expected_lines):
    print(f"Expected {set(expected_lines)}, found {set(actual_lines)}", file=sys.stderr)
    sys.exit(1)
PY
exit $?
