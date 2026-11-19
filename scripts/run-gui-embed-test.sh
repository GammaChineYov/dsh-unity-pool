#!/usr/bin/env bash
# GUI 内嵌窗自测跑批：启动测试工程 → 等报告 → 打印崩溃位置与结果
# 用法：bash scripts/run-gui-embed-test.sh [日志名]
# 前置：测试工程 C:\Users\PC\dsh-embed-test 已装 com.dsh.unity-capture，
#       且 Assets/SelfTest/Editor/DshEmbedGuiTest.cs 会自动开窗、截屏、写报告。
set -u
UNITY="/c/Program Files/Unity/Hub/Editor/2022.3.62f3c1/Editor/Unity.exe"
PROJ="C:\\Users\\PC\\dsh-embed-test"
TAG="${1:-run}"
LOG="C:\\Users\\PC\\dsh-embed-${TAG}.log"
REPORT=/c/Users/PC/dsh-embed-report.json
SHOT=/c/Users/PC/dsh-embed-shot.png

rm -f "$REPORT" "$SHOT" "/c/Users/PC/dsh-embed-${TAG}.log"
rm -f /c/Users/PC/dsh-embed-test/Temp/UnityLockfile 2>/dev/null

( cd /c/Users/PC && "$UNITY" -projectPath "$PROJ" -logFile "$LOG" ) >/dev/null 2>&1 &
echo "launched, log=/c/Users/PC/dsh-embed-${TAG}.log"

for i in $(seq 1 12); do
  sleep 10
  if [ -f "$REPORT" ]; then echo "report ready at t=$((i*10))s"; break; fi
  if grep -q "DshEmbed\] stage=create-env " "/c/Users/PC/dsh-embed-${TAG}.log" 2>/dev/null; then
    sleep 6
    if ! tasklist 2>/dev/null | grep -q "Unity.exe"; then echo "!! 编辑器进程已崩溃（t=$((i*10))s）"; break; fi
  fi
  echo "t=$((i*10))s ..."
done

echo "=== stages / errors"
grep -n "DshEmbed\] stage=\|GUI-TEST\|error CS" "/c/Users/PC/dsh-embed-${TAG}.log" 2>/dev/null | tail -20
echo "=== report"
[ -f "$REPORT" ] && cat "$REPORT" || echo "(无报告)"
