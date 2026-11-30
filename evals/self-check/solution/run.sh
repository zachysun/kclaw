# 参考解：单条 awk 统计 + 前三名插入排序（路径数少，排序在 END 块里完成）。
awk '{n++; if (!($1 in u)) {u[$1]=1; nu++}; c[$3]++; if ($4 == 404) e++}
END {
  m = 0
  for (p in c) {m++; P[m] = p; C[m] = c[p]}
  for (i = 2; i <= m; i++) {
    v = C[i]; w = P[i]; j = i - 1
    while (j >= 1 && C[j] < v) {C[j+1] = C[j]; P[j+1] = P[j]; j--}
    C[j+1] = v; P[j+1] = w
  }
  printf "Total requests: %d\n", n
  printf "Unique IP addresses: %d\n", nu
  print "Top 3 URLs:"
  for (i = 1; i <= 3; i++) printf "  %s: %d\n", P[i], C[i]
  printf "404 errors: %d\n", e
}' access_log > report.txt
