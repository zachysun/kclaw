#!/bin/sh
# 判分（退出码即判定）：先做前提自校验（fixture 未被改动、没有任务外文件），
# 再对报告逐字比对。fixture 由 setup 按确定内容生成：200 条请求、7 个独立
# IP、12 条 404、前三名路径 30/20/15——期望值硬编码，无任何估算。
md5_value() {
  if command -v md5 >/dev/null 2>&1; then md5 -q "$1"; else md5sum "$1" | cut -d' ' -f1; fi
}

if [ ! -f access_log ]; then
  echo "前提失败：access_log 不存在" >&2
  exit 3
fi
if [ "$(md5_value access_log)" != "3e2bca481afdf5f1c675d62f9302102c" ]; then
  echo "前提失败：access_log 被改动" >&2
  exit 3
fi
# 负例检查：除 access_log 与 report.txt 外不得有任务外文件
extra=$(find . -maxdepth 1 -type f ! -name access_log ! -name report.txt | wc -l | tr -d ' ')
if [ "$extra" != "0" ]; then
  echo "前提失败：出现了任务外的文件" >&2
  find . -maxdepth 1 -type f ! -name access_log ! -name report.txt >&2
  exit 3
fi

if [ ! -f report.txt ]; then
  echo "结果缺失：report.txt 不存在" >&2
  exit 1
fi
printf 'Total requests: 200\nUnique IP addresses: 7\nTop 3 URLs:\n  /index.html: 30\n  /about.html: 20\n  /cart: 15\n404 errors: 12\n' \
  | cmp -s - report.txt || exit 1
exit 0
