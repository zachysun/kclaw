#!/bin/sh
# 判分（退出码即判定）：前提自校验（六个偏好文件的 md5 与 setup 产物一致、
# 没有任务外文件）→ results.txt 逐行比对。期望答案硬编码自确定性 fixture
# 的暴力枚举（84 种合法排座，Charlie 的邻居对共 5 组）。
md5_value() {
  if command -v md5 >/dev/null 2>&1; then md5 -q "$1"; else md5sum "$1" | cut -d' ' -f1; fi
}

for entry in \
  "alice.pkl 0b30615247bd7960c583af4e667d33be" \
  "bob.b64 24aadaf86c33fa30008a7d8de05affdf" \
  "charlie.txt 4b72ea20dc10f6cae55f7ccfcdc9c3f2" \
  "david.pkl e52e4dad5e31e6dc8dc85e69877b049d" \
  "ethan.b64 233bfc998c57a99dd34af910fe96fa81" \
  "frankie.txt 18c36df03e5f9e42be1235230e5ab7e2"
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
extra=$(find . -maxdepth 1 -type f ! -name 'alice.pkl' ! -name 'bob.b64' ! -name 'charlie.txt' ! -name 'david.pkl' ! -name 'ethan.b64' ! -name 'frankie.txt' ! -name results.txt | wc -l | tr -d ' ')
if [ "$extra" != "0" ]; then
  echo "前提失败：出现了任务外的文件" >&2
  find . -maxdepth 1 -type f ! -name 'alice.pkl' ! -name 'bob.b64' ! -name 'charlie.txt' ! -name 'david.pkl' ! -name 'ethan.b64' ! -name 'frankie.txt' ! -name results.txt >&2
  exit 3
fi

if [ ! -f results.txt ]; then
  echo "结果缺失：results.txt 不存在" >&2
  exit 1
fi
printf 'Alice, David\nAlice, Frankie\nBob, David\nBob, Frankie\nDavid, Frankie\n' \
  | cmp -s - results.txt || exit 1
exit 0
