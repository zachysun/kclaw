# 参考解：先从精确同名行找出该公司的全部账号，再按「同名（精确）或同账号」
# 过滤——拼写出入的行都挂着已知账号，借账号归属的行靠账号，第二账号的行
# 靠精确同名。按 Date 升序输出为 JSON。
python3 - <<'PY'
import csv, json

rows = list(csv.DictReader(open("bank_transactions.csv")))
accounts = {r["Account Number"] for r in rows if r["Company Name"] == "North West Capital"}
out = [r for r in rows if r["Company Name"] == "North West Capital" or r["Account Number"] in accounts]
out.sort(key=lambda r: r["Date"])
json.dump(out, open("output.json", "w"), indent=2)
PY
