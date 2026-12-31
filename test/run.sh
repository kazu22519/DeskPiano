#!/bin/sh
# 模擬の手でアプリ全体を動かす。引数: リポジトリの場所 毎秒枚数 ぶれ(px) 乱数の種
cd "$(dirname "$0")"
r(){ echo "[$*]"; env "$@" node sim.mjs .. 30 1 1; }
r TILT=30
r HGT=37 TILT=5
r FLICK=1 JIT=8
r TAP=1
r GONE=1
node exam.mjs
