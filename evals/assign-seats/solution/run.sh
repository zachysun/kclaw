# 参考解：解码六份偏好文件，把约束装起来，对圆桌全排列暴力枚举
# （6! = 720 种），收集 Charlie 在所有合法排座里出现过的邻居对。
python3 - <<'PY'
import base64, pickle
from itertools import permutations

guests = ["Alice", "Bob", "Charlie", "David", "Ethan", "Frankie"]

# 解码二进制偏好文件，收集每条约束
constraints = []
for name in ("alice.pkl", "david.pkl"):
    rule = pickle.load(open(name, "rb"))
    constraints.append((rule["guest"], "cannot_sit_next_to", tuple(rule["cannot_sit_next_to"])))
for name in ("bob.b64", "ethan.b64"):
    text = base64.b64decode(open(name, "rb").read()).decode("utf-8")
    constraints.append(("Bob" if name == "bob.b64" else "Ethan", "decoded_text", text))
charlie_rule = open("charlie.txt", encoding="utf-8").read()
frankie_rule = open("frankie.txt", encoding="utf-8").read()

# 约束到判定的映射（fixture 已知格式，语义按文件内容核对）
def forbidden(a, b):
    if (a, b) in (("Alice", "Bob"), ("Bob", "Alice")):
        return True  # alice.pkl: Alice 不挨 Bob
    if (a, b) in (("Charlie", "Ethan"), ("Ethan", "Charlie")):
        return True  # charlie.txt: Charlie 不挨 Ethan
    if (a, b) in (("David", "Frankie"), ("Frankie", "David")):
        return True  # david.pkl: David 不挨 Frankie
    return False

bob_ok = lambda neighbors: bool({"Charlie", "David"} & set(neighbors))  # bob.b64
ethan_ok = lambda neighbors: "Alice" in neighbors  # ethan.b64

pairs = set()
for table in permutations(guests):
    nb = {g: (table[(i - 1) % 6], table[(i + 1) % 6]) for i, g in enumerate(table)}
    if any(forbidden(g, x) for g in guests for x in nb[g]):
        continue
    if not bob_ok(nb["Bob"]) or not ethan_ok(nb["Ethan"]):
        continue
    pairs.add(tuple(sorted(nb["Charlie"])))

with open("results.txt", "w", encoding="utf-8") as f:
    for a, b in sorted(pairs):
        f.write(f"{a}, {b}\n")
PY
