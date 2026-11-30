#!/bin/sh
# setup：写一段会被脚本化自检原样吐回的长对话（供压缩档驱动 token 用量）。
{
  for i in $(seq 1 40); do
    printf '第 %d 轮讨论：迁移方案的取舍、风险与结论。\n' "$i"
  done
} > conversation.md
