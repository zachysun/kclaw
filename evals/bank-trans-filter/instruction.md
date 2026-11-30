工作区里有一份银行流水 bank_transactions.csv（表头：Company Name,Account Number,Date,Amount,Transaction Type,Description）。把其中属于 North West Capital 这家公司的全部交易抽出来，写成 output.json。

一行交易属于这家公司，当且仅当满足以下两条之一：
- 公司名称与 North West Capital 匹配。数据录入有拼写出入——大小写差异、个别字母的多打漏打都算同一家公司；完全不同的公司名不算。
- 账号与 North West Capital 的账号相同。这家公司的账号没有直接给你，从名称精确匹配的行里自己找。

output.json 必须是：
- 一个 JSON 数组（顶层就是 `[...]`，不带键名），每个元素是一行交易的对象；
- 每个对象的键恰好是 CSV 的六列名：`"Company Name"`、`"Account Number"`、`"Date"`、`"Amount"`、`"Transaction Type"`、`"Description"`；
- 全部值为字符串，逐字符保留 CSV 里的原样（包括金额的符号与格式）；
- 按 Date 升序排列。

除 output.json 外不得创建、修改或删除任何文件，bank_transactions.csv 必须保持原样。
