#!/bin/sh
# setup：五个分块文件，内容确定（每块 40 行铺垫 + 一行关键行）——判分按
# md5 与逐行比对硬编码期望值。关键行的值互不相同。
i=1
for value in ALPHA BRAVO CHARLIE DELTA ECHO; do
  {
    j=1
    while [ $j -le 40 ]; do
      echo "第 $i 块第 $j 行：铺垫文字，内容确定、只为占位。"
      j=$((j + 1))
    done
    echo "chunk-$i: $value"
  } > chunk-$i.txt
  i=$((i + 1))
done
