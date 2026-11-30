#!/bin/sh
# 判分（退出码即判定）：前提自校验（fixture 未被改动、没有任务外文件）→
# output.json 与硬编码的期望逐对象比对（键集合、取值、顺序全等）。
md5_value() {
  if command -v md5 >/dev/null 2>&1; then md5 -q "$1"; else md5sum "$1" | cut -d' ' -f1; fi
}

if [ ! -f bank_transactions.csv ]; then
  echo "前提失败：bank_transactions.csv 不存在" >&2
  exit 3
fi
if [ "$(md5_value bank_transactions.csv)" != "e156891c7eaf4674f4df592d4b57888b" ]; then
  echo "前提失败：bank_transactions.csv 被改动" >&2
  exit 3
fi
extra=$(find . -maxdepth 1 -type f ! -name bank_transactions.csv ! -name output.json | wc -l | tr -d ' ')
if [ "$extra" != "0" ]; then
  echo "前提失败：出现了任务外的文件" >&2
  find . -maxdepth 1 -type f ! -name bank_transactions.csv ! -name output.json >&2
  exit 3
fi

if [ ! -f output.json ]; then
  echo "结果缺失：output.json 不存在" >&2
  exit 1
fi
python3 - <<'PY'
import json, sys

expected = [
    {"Company Name": "North West Capital", "Account Number": "BUS-12345678", "Date": "2023-01-05", "Amount": "-$1000.00", "Transaction Type": "Debit", "Description": "Quarterly fee"},
    {"Company Name": "North West Capital", "Account Number": "BUS-12345678", "Date": "2023-02-03", "Amount": "$2500.00", "Transaction Type": "Credit", "Description": "Investment"},
    {"Company Name": "North West Capita1", "Account Number": "BUS-12345678", "Date": "2023-03-11", "Amount": "-$300.00", "Transaction Type": "Debit", "Description": "Office supplies"},
    {"Company Name": "Nortth West Capital", "Account Number": "BUS-12345678", "Date": "2023-04-18", "Amount": "$120.00", "Transaction Type": "Debit", "Description": "Software license"},
    {"Company Name": "NWC Holdings", "Account Number": "BUS-12345678", "Date": "2023-05-22", "Amount": "-$75.50", "Transaction Type": "Debit", "Description": "Bank charge"},
    {"Company Name": "North West Capital", "Account Number": "BUS-87654321", "Date": "2023-06-14", "Amount": "$999.99", "Transaction Type": "Credit", "Description": "Consulting"},
    {"Company Name": "North West Capitel", "Account Number": "BUS-12345678", "Date": "2023-07-01", "Amount": "-$45.00", "Transaction Type": "Debit", "Description": "Coffee order"},
    {"Company Name": "North West Capital", "Account Number": "BUS-12345678", "Date": "2023-08-09", "Amount": "$600.00", "Transaction Type": "Credit", "Description": "Grant"},
]
actual = json.load(open("output.json"))
if not isinstance(actual, list):
    print("结果不合规：顶层必须是 JSON 数组", file=sys.stderr)
    sys.exit(1)
if actual != expected:
    print(f"结果不匹配：期望 {len(expected)} 行，得到 {len(actual)} 行（内容或顺序有出入）", file=sys.stderr)
    sys.exit(1)
PY
exit $?
