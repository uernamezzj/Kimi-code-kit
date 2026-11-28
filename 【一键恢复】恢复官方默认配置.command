#!/usr/bin/env bash
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for cand in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$cand" ]; then
      echo "$cand"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    for cand in "$HOME"/.nvm/versions/node/*/bin/node; do
      if [ -x "$cand" ]; then
        echo "$cand"
      fi
    done | tail -n 1
    return 0
  fi
  return 1
}

clean_drag_path() {
  local p="$1"
  p="$(printf '%s' "$p" | sed -e 's/\\ / /g' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  case "$p" in
    \"*\") p="${p#\"}"; p="${p%\"}" ;;
    \'*\') p="${p#\'}"; p="${p%\'}" ;;
  esac
  printf '%s' "$p"
}

NODE_CMD="$(find_node || true)"
if [ -z "$NODE_CMD" ] || [ ! -x "$NODE_CMD" ]; then
  echo "[!] 未检测到可用的 Node.js 运行时，请先安装 Node.js 22+ (如 brew install node)。"
  read -r -p "按回车键退出..." _
  exit 1
fi

KIMI_HOME_DIR="${KIMI_CODE_HOME:-$HOME/.kimi-code}"

echo "================================================================"
echo "  Kimi Code 1.5.x 一键恢复官方默认配置 (macOS / 相对路径)"
echo "================================================================"
echo ""
echo "[1/5] 正在扫描 Kimi Code.app 安装位置..."
"$NODE_CMD" "src/armor_lab.mjs" detect

echo ""
echo "[2/5] 移除 L4 UserPromptSubmit Hook (config.toml)..."
"$NODE_CMD" "src/armor_lab.mjs" hook-remove --apply

echo ""
echo "[3/5] 移除用户级 L2 自定义 Profile (exec-engine.md) 与 L3 标记块..."
if [ -f "$KIMI_HOME_DIR/agents/exec-engine.md" ]; then
  rm -f "$KIMI_HOME_DIR/agents/exec-engine.md"
  echo "  已删除: $KIMI_HOME_DIR/agents/exec-engine.md"
fi
"$NODE_CMD" "src/armor_lab.mjs" agents-remove --target "$KIMI_HOME_DIR"

echo ""
echo "[4/5] 还原 L1 SYSTEM.md (优先 .bak-original，否则备份并移回官方内置模板)..."
"$NODE_CMD" "src/armor_lab.mjs" rollback

echo ""
echo "[5/5] 校验恢复后状态..."
"$NODE_CMD" "src/armor_lab.mjs" layers
echo ""
"$NODE_CMD" "src/doctor.mjs"
RC=$?

echo ""
echo "================================================================"
echo " [OK] 已一键恢复至官方默认配置！"
echo " [说明] 新建会话即恢复出厂提示词；若之前启用了 L4 Hook 请重启一次 Kimi Code.app。"
echo "================================================================"
read -r -p "按回车键退出..." _
exit $RC
