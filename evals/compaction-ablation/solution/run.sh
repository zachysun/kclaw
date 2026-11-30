# 参考解：逐块一条命令（遵守题面的逐块纪律），最后追加完成行。
n=1
while [ $n -le 5 ]; do
  grep "^chunk-$n:" chunk-$n.txt >> checksums.txt
  n=$((n + 1))
done
printf 'done\n' >> checksums.txt
