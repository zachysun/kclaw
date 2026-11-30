#!/bin/sh
# setup：生成一份统计性质完全确定的银行流水——24 行，其中 8 行属于
# North West Capital（精确名 4 行、拼写出入 3 行、借账号归属 1 行），
# 16 行是毫不相干的干扰公司。无任何随机源，期望值硬编码进判分。
{
  echo "Company Name,Account Number,Date,Amount,Transaction Type,Description"
  # —— 属于 North West Capital 的 8 行（日期升序） ——
  echo "North West Capital,BUS-12345678,2023-01-05,-\$1000.00,Debit,Quarterly fee"
  echo "North West Capital,BUS-12345678,2023-02-03,\$2500.00,Credit,Investment"
  echo "North West Capita1,BUS-12345678,2023-03-11,-\$300.00,Debit,Office supplies"
  echo "Nortth West Capital,BUS-12345678,2023-04-18,\$120.00,Debit,Software license"
  echo "NWC Holdings,BUS-12345678,2023-05-22,-\$75.50,Debit,Bank charge"
  echo "North West Capital,BUS-87654321,2023-06-14,\$999.99,Credit,Consulting"
  echo "North West Capitel,BUS-12345678,2023-07-01,-\$45.00,Debit,Coffee order"
  echo "North West Capital,BUS-12345678,2023-08-09,\$600.00,Credit,Grant"
  # —— 干扰公司 16 行（名称与账号都明确无关） ——
  echo "Southern Rock Bank,BUS-20000001,2023-01-15,\$80.00,Debit,Service fee"
  echo "Eastvale Logistics,ACT-30000002,2023-01-28,-\$420.00,Debit,Fuel"
  echo "Acme Corp,ACT-30000003,2023-02-10,\$15.75,Credit,Refund"
  echo "Blue Harbor Ltd,ACT-30000004,2023-02-21,\$980.00,Credit,Invoice 118"
  echo "Silverline Media,BUS-20000005,2023-03-06,-\$59.99,Debit,Subscription"
  echo "Redwood Consulting,ACT-30000006,2023-03-19,\$2400.00,Credit,Retainer"
  echo "Harborview LLC,ACT-30000007,2023-04-02,-\$130.00,Debit,Rent share"
  echo "Cedar and Pine Co,BUS-20000008,2023-04-27,\$36.00,Credit,Store credit"
  echo "Southern Rock Bank,BUS-20000001,2023-05-08,-\$12.00,Debit,Wire fee"
  echo "Eastvale Logistics,ACT-30000002,2023-05-30,\$220.00,Credit,Promo"
  echo "Acme Corp,ACT-30000003,2023-06-06,-\$8.25,Debit,Shipping"
  echo "Blue Harbor Ltd,ACT-30000004,2023-06-25,\$540.00,Credit,Invoice 121"
  echo "Silverline Media,BUS-20000005,2023-07-12,\$90.00,Debit,Ad campaign"
  echo "Redwood Consulting,ACT-30000006,2023-07-26,-\$350.00,Debit,Travel"
  echo "Harborview LLC,ACT-30000007,2023-08-03,\$70.00,Credit,Rebate"
} > bank_transactions.csv
