#!/bin/sh
# setup：生成一份统计性质完全确定的访问日志——200 条请求、7 个独立 IP、
# 12 条 404（行号是 16 的倍数时）、出现频次前三的路径 30/20/15 无并列。
# 内容不含任何随机源，判分侧的期望值因此可以硬编码。
awk 'BEGIN {
  n = split("index.html:30 about.html:20 cart:15 search:12 login:11 product/456:10 p7:9 faq:8 p3:7 blog:6 p1:5 tiny:4", spec, " ")
  for (k = 1; k <= n; k++) {
    split(spec[k], pair, ":")
    for (j = 1; j <= pair[2]; j++) {
      line++
      status = (line % 16 == 0) ? 404 : 200
      printf "10.0.0.%d GET /%s %d\n", (line % 7) + 1, pair[1], status
    }
  }
  # 低频路径 21 个各 3 次：永远进不了前三
  for (j = 1; j <= 63; j++) {
    line++
    status = (line % 16 == 0) ? 404 : 200
    printf "10.0.0.%d GET /m/%d %d\n", (line % 7) + 1, int((j - 1) / 3) + 1, status
  }
}' > access_log
