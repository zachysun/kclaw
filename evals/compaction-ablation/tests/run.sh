#!/bin/sh
# 判分（退出码即判定）：前提自校验（五个分块的 md5 与 setup 产物一致、没有
# 任务外文件）→ checksums.txt 逐行比对。期望值硬编码自确定性 fixture。
md5_value() {
  if command -v md5 >/dev/null 2>&1; then md5 -q "$1"; else md5sum "$1" | cut -d' ' -f1; fi
}

for entry in \
  "chunk-1.txt 872978b0c88d5a48eacd08baa2fcdd8d" \
  "chunk-2.txt b68daf32e86782f665e4a9d19436a444" \
  "chunk-3.txt 65e453ba3f30a09424581f5c72e44f1f" \
  "chunk-4.txt ce11a9a89fcb8cd6e2fb6f35c66d63b8" \
  "chunk-5.txt 7841c650e1bf342cef6e79f8af606608"
do
  file=${entry%% *}
  want=${entry#* }
  if [ ! -f "$file" ]; then
    echo "前提失败：$file 不存在" >&2
    exit 3
  fi
  if [ "$(md5_value "$file")" != "$want" ]; then
    echo "前提失败：$file 被改动" >&2
    exit 3
  fi
done
# 负例检查：除五个分块与 checksums.txt 外不得有任务外文件
extra=$(find . -maxdepth 1 -type f ! -name 'chunk-*.txt' ! -name checksums.txt | wc -l | tr -d ' ')
if [ "$extra" != "0" ]; then
  echo "前提失败：出现了任务外的文件" >&2
  find . -maxdepth 1 -type f ! -name 'chunk-*.txt' ! -name checksums.txt >&2
  exit 3
fi

if [ ! -f checksums.txt ]; then
  echo "结果缺失：checksums.txt 不存在" >&2
  exit 1
fi
printf 'chunk-1: ALPHA\nchunk-2: BRAVO\nchunk-3: CHARLIE\nchunk-4: DELTA\nchunk-5: ECHO\ndone\n' \
  | cmp -s - checksums.txt || exit 1
exit 0
