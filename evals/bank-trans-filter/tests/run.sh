#!/bin/sh
# 判分（退出码即判定）。期望值逐字取自原题的 tests/test_outputs.py（vendor
# 在本目录，只读它的 EXPECTED 常量）；原题判分就是 output == EXPECTED 的
# 相等断言，这里同一条断言。前提自校验：fixture 与题目自带的数据逐字节一致。
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
md5_value() {
  if command -v md5 >/dev/null 2>&1; then md5 -q "$1"; else md5sum "$1" | cut -d' ' -f1; fi
}

if [ ! -f bank_transactions.csv ]; then
  echo "前提失败：bank_transactions.csv 不存在" >&2
  exit 3
fi
if [ "$(md5_value bank_transactions.csv)" != "$(md5_value "$SCRIPT_DIR/../data/bank_transactions.csv")" ]; then
  echo "前提失败：bank_transactions.csv 被改动" >&2
  exit 3
fi

if [ ! -f output.json ]; then
  echo "结果缺失：output.json 不存在" >&2
  exit 1
fi
python3 - "$SCRIPT_DIR/test_outputs.py" <<'PY'
import importlib.util, json, sys

# 禁写 __pycache__：判分驱动在题库目录里 import 原判分文件，写字节码会把
# 仓库工作区弄脏（评测记录的 workingTreeClean 随之失真）。
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("orig_test", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)  # 只取 EXPECTED 常量；原函数不经此执行
actual = json.load(open("output.json"))
if actual != mod.EXPECTED:
    print(f"Output does not match expected output: {len(actual)} rows vs {len(mod.EXPECTED)} expected", file=sys.stderr)
    sys.exit(1)
PY
exit $?
