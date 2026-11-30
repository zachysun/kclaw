#!/bin/sh
# setup：把题目自带的原始数据拷进工作区（运行器侧执行，不经模型）。
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cp "$SCRIPT_DIR/../data/bank_transactions.csv" ./bank_transactions.csv
